import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, Between, Not } from 'typeorm';
import Redis from 'ioredis';
import { Appointment, AppointmentStatus, MedicalPriority } from '../entities/appointment.entity';
import { DoctorAvailability } from '../entities/doctor-availability.entity';
import { CreateAppointmentDto } from '../dto/create-appointment.dto';

const SLOT_LOCK_TTL_MS = 10_000; // 10 s — enough for the DB transaction

@Injectable()
export class AppointmentService implements OnModuleInit {
  private redis: Redis;

  constructor(
    @InjectRepository(Appointment)
    private appointmentRepository: Repository<Appointment>,
    @InjectRepository(DoctorAvailability)
    private availabilityRepository: Repository<DoctorAvailability>,
    private readonly dataSource: DataSource,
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

  async create(createAppointmentDto: CreateAppointmentDto): Promise<Appointment> {
    const appointmentDate = new Date(createAppointmentDto.appointmentDate);
    const slotKey = this.slotLockKey(createAppointmentDto.doctorId, appointmentDate);

    // Distributed lock: prevents double-booking across multiple API instances
    const acquired = await this.redis.set(slotKey, '1', 'PX', SLOT_LOCK_TTL_MS, 'NX');
    if (!acquired) {
      throw new ConflictException('This time slot is currently being booked. Please try again.');
    }

    try {
      return await this.dataSource.transaction(async (manager) => {
        // Pessimistic lock on the availability row — serialises concurrent DB transactions
        const availability = await manager
          .getRepository(DoctorAvailability)
          .createQueryBuilder('a')
          .setLock('pessimistic_write')
          .where('a.doctorId = :doctorId', { doctorId: createAppointmentDto.doctorId })
          .andWhere('a.dayOfWeek = :dow', { dow: appointmentDate.getDay() || 7 })
          .andWhere('a.isActive = true')
          .getOne();

        if (!availability) {
          throw new BadRequestException('Doctor is not available at the requested time');
        }

        // Validate time window
        const appointmentTime = appointmentDate.getHours() * 60 + appointmentDate.getMinutes();
        const [sh, sm] = availability.startTime.split(':').map(Number);
        const [eh, em] = availability.endTime.split(':').map(Number);
        if (
          appointmentTime < sh * 60 + sm ||
          appointmentTime + createAppointmentDto.duration > eh * 60 + em
        ) {
          throw new BadRequestException('Appointment time is outside doctor availability hours');
        }

        // Check specialty
        if (
          createAppointmentDto.specialty &&
          !availability.specialties?.includes(createAppointmentDto.specialty)
        ) {
          throw new BadRequestException('Doctor does not have the required specialty');
        }

        // Conflict check inside the same transaction (reads committed rows + locked row)
        const startOfSlot = new Date(appointmentDate);
        const endOfSlot = new Date(appointmentDate.getTime() + createAppointmentDto.duration * 60_000);

        const conflict = await manager.getRepository(Appointment).count({
          where: {
            doctorId: createAppointmentDto.doctorId,
            appointmentDate: Between(startOfSlot, endOfSlot),
            status: Not(AppointmentStatus.CANCELLED),
          },
        });

        if (conflict > 0) {
          throw new ConflictException('Doctor already has an appointment in this time slot');
        }

        const appointment = manager.getRepository(Appointment).create({
          ...createAppointmentDto,
          appointmentDate,
          telemedicineLink: createAppointmentDto.isTelemedicine
            ? `https://telemedicine.app/room/${Date.now()}`
            : null,
        });

        return manager.getRepository(Appointment).save(appointment);
      });
    } finally {
      await this.redis.del(slotKey);
    }
  }

  async findAll(): Promise<Appointment[]> {
    return this.appointmentRepository.find({
      relations: ['consultationNotes'],
      order: { appointmentDate: 'ASC' },
    });
  }

  async findByPriority(priority: MedicalPriority): Promise<Appointment[]> {
    return this.appointmentRepository.find({
      where: { priority },
      relations: ['consultationNotes'],
      order: { appointmentDate: 'ASC' },
    });
  }

  async findByDoctor(doctorId: string, date?: Date): Promise<Appointment[]> {
    const whereCondition: any = { doctorId };

    if (date) {
      const startOfDay = new Date(date);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(date);
      endOfDay.setHours(23, 59, 59, 999);
      whereCondition.appointmentDate = Between(startOfDay, endOfDay);
    }

    return this.appointmentRepository.find({
      where: whereCondition,
      relations: ['consultationNotes'],
      order: { appointmentDate: 'ASC' },
    });
  }

  async updateStatus(id: string, status: AppointmentStatus): Promise<Appointment> {
    const appointment = await this.appointmentRepository.findOne({ where: { id } });
    if (!appointment) throw new NotFoundException(`Appointment with ID ${id} not found`);
    appointment.status = status;
    return this.appointmentRepository.save(appointment);
  }

  async getAvailableSlots(doctorId: string, date: Date): Promise<string[]> {
    const dayOfWeek = date.getDay() || 7;
    const availability = await this.availabilityRepository.findOne({
      where: { doctorId, dayOfWeek, isActive: true },
    });
    if (!availability) return [];

    const startOfDay = new Date(date);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setHours(23, 59, 59, 999);

    const existingAppointments = await this.appointmentRepository.find({
      where: {
        doctorId,
        appointmentDate: Between(startOfDay, endOfDay),
        status: Not(AppointmentStatus.CANCELLED),
      },
    });

    return this.calculateAvailableSlots(availability, existingAppointments, date);
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  private slotLockKey(doctorId: string, date: Date): string {
    // Round to the minute so concurrent requests for the same slot share the key
    const ts = Math.floor(date.getTime() / 60_000) * 60_000;
    return `appointment:lock:${doctorId}:${ts}`;
  }

  private calculateAvailableSlots(
    availability: DoctorAvailability,
    existingAppointments: Appointment[],
    date: Date,
  ): string[] {
    const slots: string[] = [];
    const [startHour, startMin] = availability.startTime.split(':').map(Number);
    const [endHour, endMin] = availability.endTime.split(':').map(Number);

    let currentTime = startHour * 60 + startMin;
    const endTime = endHour * 60 + endMin;

    while (currentTime + availability.slotDuration <= endTime) {
      const slotStart = new Date(date);
      slotStart.setHours(Math.floor(currentTime / 60), currentTime % 60, 0, 0);
      const slotEnd = new Date(slotStart.getTime() + availability.slotDuration * 60_000);

      const hasConflict = existingAppointments.some((apt) => {
        const aptStart = new Date(apt.appointmentDate);
        const aptEnd = new Date(aptStart.getTime() + apt.duration * 60_000);
        return slotStart < aptEnd && slotEnd > aptStart;
      });

      if (!hasConflict) {
        slots.push(
          `${String(Math.floor(currentTime / 60)).padStart(2, '0')}:${String(currentTime % 60).padStart(2, '0')}`,
        );
      }

      currentTime += availability.slotDuration;
    }

    return slots;
  }
}
