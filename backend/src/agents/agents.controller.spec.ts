import { UnauthorizedException } from '@nestjs/common';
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

  it('returns only the verified Agent identity for its active API key', async () => {
    mockAgentsService.validateAgentApiKey.mockResolvedValueOnce({ id: 'seat-1', name: 'East', userId: 'private' });
    const request = { headers: { authorization: 'Bearer agent-key' } } as RequestWithUser;
    await expect(controller.getAgentIdentity(request)).resolves.toEqual({ id: 'seat-1', displayName: 'East' });
    expect(mockAgentsService.validateAgentApiKey).toHaveBeenLastCalledWith('agent-key');
  });

  it('rejects expired Agent keys and human session tokens', async () => {
    for (const token of ['expired-agent-key', 'user-session-token']) {
      mockAgentsService.validateAgentApiKey.mockResolvedValueOnce(null);
      const request = { headers: { authorization: 'Bearer ' + token } } as RequestWithUser;
      await expect(controller.getAgentIdentity(request)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });
});
