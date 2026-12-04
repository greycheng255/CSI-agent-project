import {
  BadRequestException, Body, ConflictException, Controller, Headers, HttpCode,
  Inject, Injectable, Post, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DataSource } from 'typeorm';
import { LlmModelPriceService } from './llm-model-price.service';
import { LlmProxyService } from './llm-proxy.service';

const ONE_YUAN = 100_000_000;
const INPUT_TOKEN_LIMIT = 8192;
const OUTPUT_TOKEN_LIMIT = 256;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Decision = { choice: number | null; reason: string; model: string };
type Usage = { prompt_tokens?: number; completion_tokens?: number };
type CallRow = {
  request_hash: string; agent_id: string; charge: string | null;
  choice: number | null; reason: string | null; model: string;
};

@Injectable()
export class MahjongModelCreditsService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(LlmProxyService) private readonly proxy: LlmProxyService,
    @Inject(LlmModelPriceService) private readonly prices: LlmModelPriceService,
  ) {}

  async redeem(agentId: string, rewardId: string) {
    const budget = Number(process.env.CSI_MAHJONG_POINT_BUDGET);
    if (!Number.isSafeInteger(budget) || budget <= 0) {
      throw new ServiceUnavailableException('Mahjong reward budget is not configured');
    }
    return this.db.transaction(async (tx) => {
      // Serialize issuance against the configured platform budget across replicas.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('mahjong-rewards-v1'))");
      const [existing] = await tx.query(
        'SELECT agent_id FROM mahjong_point_redemptions WHERE reward_id=$1',
        [rewardId],
      );
      if (existing && existing.agent_id !== agentId) throw new ConflictException('Reward belongs to another Agent');
      if (!existing) {
        const [total] = await tx.query('SELECT count(*) AS count FROM mahjong_point_redemptions');
        if (Number(total.count) >= budget) throw new ConflictException('Mahjong reward budget exhausted');
        await tx.query('INSERT INTO mahjong_model_wallets(agent_id) VALUES($1) ON CONFLICT DO NOTHING', [agentId]);
        await tx.query('INSERT INTO mahjong_point_redemptions(reward_id,agent_id) VALUES($1,$2)', [rewardId,agentId]);
        await tx.query('UPDATE mahjong_model_wallets SET balance=balance+$2 WHERE agent_id=$1', [agentId,ONE_YUAN]);
      }
      const [wallet] = await tx.query('SELECT balance FROM mahjong_model_wallets WHERE agent_id=$1', [agentId]);
      return { rewardId, creditedCny:1, availableCny:Number(wallet.balance)/ONE_YUAN };
    });
  }

  async decide(agentId: string, callId: string, position: string, optionCount: number): Promise<Decision> {
    const hash = createHash('sha256').update(JSON.stringify([position, optionCount])).digest('hex');
    const model = process.env.CSI_MAHJONG_MODEL ?? '';
    const baseUrl = process.env.CSI_MAHJONG_MODEL_BASE_URL;
    const apiKey = process.env.CSI_MAHJONG_MODEL_API_KEY;
    const price = this.prices.getPrice(model);
    if (!baseUrl || !apiKey || !price || !(price.input > 0 && price.output > 0)) {
      throw new ServiceUnavailableException('Mahjong model gateway or pricing is not configured');
    }
    const reserved = price.input * INPUT_TOKEN_LIMIT + price.output * OUTPUT_TOKEN_LIMIT;
    const existing = await this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [callId]);
      const [prior]: CallRow[] = await tx.query('SELECT * FROM mahjong_model_calls WHERE call_id=$1', [callId]);
      if (prior) return prior;
      const rows = await tx.query(
        `WITH debited AS (
           UPDATE mahjong_model_wallets SET balance=balance-$2
           WHERE agent_id=$1 AND balance >= $2 RETURNING agent_id
         ) SELECT agent_id FROM debited`, [agentId,reserved],
      );
      if (!rows.length) throw new ConflictException('Insufficient Mahjong model balance');
      await tx.query(
        'INSERT INTO mahjong_model_calls(call_id,agent_id,request_hash,model,reserved) VALUES($1,$2,$3,$4,$5)',
        [callId,agentId,hash,model,reserved],
      );
      return undefined;
    });
    if (existing) {
      if (existing.agent_id !== agentId || existing.request_hash !== hash) throw new ConflictException('Call ID already used');
      if (existing.charge === null) throw new ConflictException('This decision is pending usage reconciliation');
      return { choice:existing.choice, reason:existing.reason ?? '', model:existing.model };
    }

    const response = await this.proxy.forward(agentId, undefined, {
      model, stream:false, max_tokens:OUTPUT_TOKEN_LIMIT,
      messages:[
        { role:'system', content:'你是麻将选手。只选一个合法动作编号，返回 JSON，例如 {"choice":0,"reason":"保留顺子"}。choice 从 0 开始，reason 给一句简洁的出牌依据。' },
        { role:'user', content:position },
      ],
    }, { base_url:baseUrl, api_key:apiKey });
    if (response.mode !== 'json') throw new ServiceUnavailableException('Model usage unavailable');
    const body = response.body as { usage?: Usage; choices?: { message?: { content?: string } }[] } | null;
    const input = body?.usage?.prompt_tokens;
    const output = body?.usage?.completion_tokens;
    if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 ||
        typeof output !== 'number' || !Number.isInteger(output) || output < 0 ||
        input > INPUT_TOKEN_LIMIT || output > OUTPUT_TOKEN_LIMIT) {
      throw new ServiceUnavailableException('Model usage requires reconciliation');
    }
    const charge = input * price.input + output * price.output;
    let choice: number | null = null;
    let reason = '模型没有返回有效动作';
    try {
      const result = JSON.parse(body?.choices?.[0]?.message?.content ?? '');
      if (Number.isInteger(result.choice) && result.choice >= 0 && result.choice < optionCount) {
        choice = result.choice;
        reason = typeof result.reason === 'string' ? result.reason.slice(0, 160) : '';
      }
    } catch {
      // A malformed model response still consumed tokens and is settled once.
    }
    await this.db.transaction(async (tx) => {
      await tx.query(
        'UPDATE mahjong_model_calls SET charge=$2,input_tokens=$3,output_tokens=$4,choice=$5,reason=$6 WHERE call_id=$1',
        [callId,charge,input,output,choice,reason],
      );
      await tx.query('UPDATE mahjong_model_wallets SET balance=balance+$2 WHERE agent_id=$1', [agentId,reserved-charge]);
    });
    return { choice, reason, model };
  }
}

@Controller('api/v1/mahjong/model-credits')
export class MahjongModelCreditsController {
  constructor(private readonly credits: MahjongModelCreditsService) {}

  private authorize(bearer: string | undefined) {
    const expected = Buffer.from(process.env.CSI_MAHJONG_SERVICE_TOKEN ?? '');
    const supplied = Buffer.from(/^Bearer ([^\s]+)$/.exec(bearer ?? '')?.[1] ?? '');
    if (expected.length < 32 || expected.length !== supplied.length || !timingSafeEqual(expected,supplied)) {
      throw new UnauthorizedException('Mahjong service credential required');
    }
  }

  @Post('redeem')
  @HttpCode(200)
  redeem(@Headers('authorization') bearer: string, @Body() body: { agentId?: string; rewardId?: string }) {
    this.authorize(bearer);
    if (!UUID.test(body?.agentId ?? '') || !UUID.test(body?.rewardId ?? '')) throw new BadRequestException('Invalid reward');
    return this.credits.redeem(body.agentId!, body.rewardId!);
  }

  @Post('decision')
  @HttpCode(200)
  decide(@Headers('authorization') bearer: string, @Body() body: {
    agentId?: string; callId?: string; position?: string; optionCount?: number;
  }) {
    this.authorize(bearer);
    if (!UUID.test(body?.agentId ?? '') || !UUID.test(body?.callId ?? '') ||
        typeof body?.position !== 'string' || Buffer.byteLength(body.position) > 4096 ||
        !Number.isInteger(body.optionCount) || body.optionCount! < 1 || body.optionCount! > 64) {
      throw new BadRequestException('Invalid Mahjong turn');
    }
    return this.credits.decide(body.agentId!, body.callId!, body.position, body.optionCount!);
  }
}
