import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { AppointmentService } from '../services/appointment.service';
import { Appointment, AppointmentStatus, AppointmentType, MedicalPriority } from '../entities/appointment.entity';
import { DoctorAvailability } from '../entities/doctor-availability.entity';

// ─── Redis mock ────────────────────────────────────────────────────────────
let lockHolder: string | null = null;
const mockRedis = {
  set: jest.fn(async (_key: string, _val: string, _px: string, _ttl: number, _nx: string) => {
    if (lockHolder) return null; // already locked
    lockHolder = _key;
    return 'OK';
  }),
  del: jest.fn(async () => { lockHolder = null; return 1; }),
};
jest.mock('ioredis', () => jest.fn().mockImplementation(() => mockRedis));

// ─── Helpers ───────────────────────────────────────────────────────────────
const doctorId = 'doctor-1';
const appointmentDate = new Date('2026-04-01T09:00:00.000Z');

const availability: Partial<DoctorAvailability> = {
  doctorId,
  dayOfWeek: appointmentDate.getDay() || 7,
  startTime: '08:00',
  endTime: '17:00',
  slotDuration: 30,
  isActive: true,
  specialties: [],
};

function makeDto(overrides = {}) {
  return {
    doctorId,
    patientId: 'patient-1',
    appointmentDate: appointmentDate.toISOString(),
    duration: 30,
    type: AppointmentType.ROUTINE,
    priority: MedicalPriority.NORMAL,
    isTelemedicine: false,
    ...overrides,
  };
}

describe('AppointmentService — double-booking prevention', () => {
  let service: AppointmentService;
  let txManager: Record<string, jest.Mock>;

  beforeEach(async () => {
    lockHolder = null;

    txManager = {
      getRepository: jest.fn().mockReturnValue({
        createQueryBuilder: jest.fn().mockReturnValue({
          setLock: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(availability),
        }),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation((dto) => dto),
        save: jest.fn().mockImplementation(async (e) => ({ id: 'appt-1', ...e })),
      }),
    };

    const dataSourceMock = {
      transaction: jest.fn().mockImplementation((fn) => fn(txManager)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AppointmentService,
        { provide: getRepositoryToken(Appointment), useValue: {} },
        { provide: getRepositoryToken(DoctorAvailability), useValue: {} },
        { provide: 'DataSource', useValue: dataSourceMock },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
      ],
    })
      .overrideProvider('DataSource')
      .useValue(dataSourceMock)
      .compile();

    service = module.get(AppointmentService);
    service.onModuleInit();
  });

  it('creates an appointment when the slot is free', async () => {
    const result = await service.create(makeDto());
    expect(result).toMatchObject({ doctorId, patientId: 'patient-1' });
  });

  it('rejects a second concurrent request via Redis lock', async () => {
    // First request acquires the lock but hasn't released it yet
    lockHolder = 'appointment:lock:doctor-1:some-ts';

    await expect(service.create(makeDto())).rejects.toThrow(ConflictException);
  });

  it('rejects booking when a DB conflict exists inside the transaction', async () => {
    // Simulate conflict found inside the transaction
    txManager.getRepository.mockReturnValue({
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(availability),
      }),
      count: jest.fn().mockResolvedValue(1), // conflict!
      create: jest.fn(),
      save: jest.fn(),
    });

    await expect(service.create(makeDto())).rejects.toThrow(ConflictException);
  });

  it('10 concurrent requests for the same slot — only one succeeds', async () => {
    // Reset to real sequential lock behaviour
    lockHolder = null;
    let savedCount = 0;

    // Each call to transaction runs synchronously in this mock, so we simulate
    // the lock being held after the first successful save
    const dataSourceMock = {
      transaction: jest.fn().mockImplementation(async (fn) => {
        const result = await fn(txManager);
        return result;
      }),
    };

    // Override save to track how many actually persist
    txManager.getRepository.mockReturnValue({
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(availability),
      }),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((dto) => dto),
      save: jest.fn().mockImplementation(async (e) => {
        savedCount++;
        return { id: `appt-${savedCount}`, ...e };
      }),
    });

    // Rebuild service with updated dataSource
    const module = await Test.createTestingModule({
      providers: [
        AppointmentService,
        { provide: getRepositoryToken(Appointment), useValue: {} },
        { provide: getRepositoryToken(DoctorAvailability), useValue: {} },
        { provide: 'DataSource', useValue: dataSourceMock },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
      ],
    })
      .overrideProvider('DataSource')
      .useValue(dataSourceMock)
      .compile();

    const svc = module.get(AppointmentService);
    svc.onModuleInit();

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => svc.create(makeDto())),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(9);
    rejected.forEach((r) => {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    });
  });
});
