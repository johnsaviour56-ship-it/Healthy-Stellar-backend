import { ConflictException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { GdprRequest, GdprRequestType, GdprRequestStatus } from '../entities/gdpr-request.entity';

const LOCK_TTL_MS = 30_000;
const ACTIVE_STATUSES = [GdprRequestStatus.PENDING, GdprRequestStatus.IN_PROGRESS];

@Injectable()
export class GdprService implements OnModuleInit {
  private readonly logger = new Logger(GdprService.name);
  private redis: Redis;

  constructor(
    @InjectRepository(GdprRequest)
    private readonly gdprRequestRepository: Repository<GdprRequest>,
    @InjectQueue('gdpr') private gdprQueue: Queue,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    this.redis = new Redis({
      host: this.config.get('REDIS_HOST', 'localhost'),
      port: this.config.get<number>('REDIS_PORT', 6379),
      password: this.config.get('REDIS_PASSWORD'),
      lazyConnect: true,
    });
  }

  async createExportRequest(userId: string): Promise<GdprRequest> {
    return this.withLock(userId, async () => {
      await this.assertNoPendingRequest(userId, GdprRequestType.EXPORT);

      const request = this.gdprRequestRepository.create({
        userId,
        type: GdprRequestType.EXPORT,
        status: GdprRequestStatus.PENDING,
      });
      await this.gdprRequestRepository.save(request);
      await this.gdprQueue.add('export-data', { requestId: request.id, userId });

      this.logger.log(`Export request ${request.id} queued for user ${userId}`);
      return request;
    });
  }

  async createErasureRequest(userId: string): Promise<GdprRequest> {
    return this.withLock(userId, async () => {
      // Reject if an active EXPORT is running — erasure during export is non-compliant
      const activeExport = await this.gdprRequestRepository.findOne({
        where: { userId, type: GdprRequestType.EXPORT, status: In(ACTIVE_STATUSES) },
      });
      if (activeExport) {
        throw new ConflictException(
          `An active data export (${activeExport.id}) is in progress. Submit the erasure request after the export completes.`,
        );
      }

      await this.assertNoPendingRequest(userId, GdprRequestType.ERASURE);

      const request = this.gdprRequestRepository.create({
        userId,
        type: GdprRequestType.ERASURE,
        status: GdprRequestStatus.PENDING,
      });
      await this.gdprRequestRepository.save(request);
      await this.gdprQueue.add('erase-data', { requestId: request.id, userId });

      this.logger.log(`Erasure request ${request.id} queued for user ${userId}`);
      return request;
    });
  }

  async getRequestsByUser(userId: string): Promise<GdprRequest[]> {
    return this.gdprRequestRepository.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private async assertNoPendingRequest(userId: string, type: GdprRequestType): Promise<void> {
    const existing = await this.gdprRequestRepository.findOne({
      where: { userId, type, status: In(ACTIVE_STATUSES) },
    });
    if (existing) {
      throw new ConflictException(
        `A ${type} request (${existing.id}) is already pending or in progress.`,
      );
    }
  }

  /**
   * Acquires a per-user Redis distributed lock (SETNX) for the duration of
   * the critical section, then releases it unconditionally.
   */
  private async withLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = `gdpr:lock:${userId}`;
    const acquired = await this.redis.set(lockKey, '1', 'PX', LOCK_TTL_MS, 'NX');
    if (!acquired) {
      throw new ConflictException(
        'Another GDPR request is being processed for this user. Please retry shortly.',
      );
    }
    try {
      return await fn();
    } finally {
      await this.redis.del(lockKey);
    }
  }
}
