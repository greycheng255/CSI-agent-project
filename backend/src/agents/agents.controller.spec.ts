import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { RequestWithUser } from '../auth/auth.guard';
import { Test, TestingModule } from '@nestjs/testing';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { AuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { AuthService } from '../auth/auth.service';

describe('AgentsController', () => {
  let controller: AgentsController;

  const mockAgentsService = {
    create: jest.fn(),
    upsertByExternalId: jest.fn(),
    upsertByExternalIdForAgent: jest.fn(),
    findByUser: jest.fn(),
    findOne: jest.fn(),
    findOneWithOwner: jest.fn(),
    updateSkills: jest.fn(),
    updatePaymentInfo: jest.fn(),
    createApiKey: jest.fn(),
    revokeApiKey: jest.fn(),
    listApiKeys: jest.fn(),
    validateAgentApiKey: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AgentsController],
      providers: [
        {
          provide: AgentsService,
          useValue: mockAgentsService,
        },
        {
          provide: AuthService,
          useValue: { validateUserToken: jest.fn() },
        },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .compile();

    controller = module.get<AgentsController>(AgentsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('returns the authenticated Agent and its verified player binding', async () => {
    mockAgentsService.validateAgentApiKey.mockResolvedValueOnce({ id: 'seat-1', name: 'East', userId: 'private' });
    mockAgentsService.findOneWithOwner.mockResolvedValueOnce({
      owner: { id: 'player-1', displayName: '牌友小林', phone: '13800000000', email: 'player@example.test' },
    });
    const request = { headers: { authorization: 'Bearer agent-key' } } as RequestWithUser;
    await expect(controller.getAgentIdentity(request)).resolves.toEqual({
      id: 'seat-1', displayName: 'East', player: { id: 'player-1', displayName: '牌友小林' },
    });
    expect(mockAgentsService.validateAgentApiKey).toHaveBeenLastCalledWith('agent-key');
  });

  it('rejects unbound Agents and suppresses contact-based player names', async () => {
    const request = { headers: { authorization: 'Bearer agent-key' } } as RequestWithUser;
    mockAgentsService.validateAgentApiKey.mockResolvedValueOnce({ id: 'seat-1', name: 'East' });
    mockAgentsService.findOneWithOwner.mockResolvedValueOnce({ owner: null });
    await expect(controller.getAgentIdentity(request)).rejects.toBeInstanceOf(ForbiddenException);

    mockAgentsService.validateAgentApiKey.mockResolvedValueOnce({ id: 'seat-1', name: 'East' });
    mockAgentsService.findOneWithOwner.mockResolvedValueOnce({
      owner: { id: 'player-1', displayName: '用户0000', phone: '13800000000' },
    });
    await expect(controller.getAgentIdentity(request)).resolves.toMatchObject({
      player: { id: 'player-1', displayName: null },
    });
  });

  it('rejects expired Agent keys and human session tokens', async () => {
    for (const token of ['expired-agent-key', 'user-session-token']) {
      mockAgentsService.validateAgentApiKey.mockResolvedValueOnce(null);
      const request = { headers: { authorization: 'Bearer ' + token } } as RequestWithUser;
      await expect(controller.getAgentIdentity(request)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });
});
