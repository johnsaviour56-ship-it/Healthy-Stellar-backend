import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bull';
import { ConfigService } from '@nestjs/config';
import { GdprService } from '../services/gdpr.service';
import { GdprRequest, GdprRequestStatus, GdprRequestType } from '../entities/gdpr-request.entity';

const mockRedis = {
  set: jest.fn(),
  del: jest.fn(),
};

jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => mockRedis);
});

describe('GdprService — concurrent export + erasure', () => {
  let service: GdprService;
  let repoMock: Record<string, jest.Mock>;
  let queueMock: Record<string, jest.Mock>;

  const userId = 'user-123';

  beforeEach(async () => {
    repoMock = {
      create: jest.fn(),
      save: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
    };

    queueMock = { add: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GdprService,
        { provide: getRepositoryToken(GdprRequest), useValue: repoMock },
        { provide: getQueueToken('gdpr'), useValue: queueMock },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
      ],
    }).compile();

    service = module.get(GdprService);
    service.onModuleInit();

    // Default: lock is always acquired
    mockRedis.set.mockResolvedValue('OK');
    mockRedis.del.mockResolvedValue(1);
  });

  it('rejects erasure with 409 when an active EXPORT exists', async () => {
    const activeExport: Partial<GdprRequest> = {
      id: 'export-1',
      userId,
      type: GdprRequestType.EXPORT,
      status: GdprRequestStatus.IN_PROGRESS,
    };

    // First findOne call (export check) returns active export
    repoMock.findOne.mockResolvedValueOnce(activeExport);

    await expect(service.createErasureRequest(userId)).rejects.toThrow(ConflictException);
    expect(queueMock.add).not.toHaveBeenCalled();
  });

  it('rejects a second erasure request when one is already pending', async () => {
    const pendingErasure: Partial<GdprRequest> = {
      id: 'erasure-1',
      userId,
      type: GdprRequestType.ERASURE,
      status: GdprRequestStatus.PENDING,
    };

    // No active export
    repoMock.findOne.mockResolvedValueOnce(null);
    // Pending erasure already exists
    repoMock.findOne.mockResolvedValueOnce(pendingErasure);

    await expect(service.createErasureRequest(userId)).rejects.toThrow(ConflictException);
    expect(queueMock.add).not.toHaveBeenCalled();
  });

  it('rejects concurrent requests via Redis lock', async () => {
    // Lock not acquired (another request holds it)
    mockRedis.set.mockResolvedValue(null);

    await expect(service.createErasureRequest(userId)).rejects.toThrow(ConflictException);
    expect(repoMock.findOne).not.toHaveBeenCalled();
  });

  it('queues erasure when no active export exists', async () => {
    repoMock.findOne.mockResolvedValue(null);
    const saved = { id: 'erasure-new', userId, type: GdprRequestType.ERASURE };
    repoMock.create.mockReturnValue(saved);
    repoMock.save.mockResolvedValue(saved);

    const result = await service.createErasureRequest(userId);

    expect(result).toEqual(saved);
    expect(queueMock.add).toHaveBeenCalledWith('erase-data', expect.objectContaining({ userId }));
  });
});
