import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
  JoinColumn,
} from 'typeorm';
import { User } from '../user/user-entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../property/entities/unit.entity';
import { ManagementPackage } from './management-package/management-package.entity';

export enum SubscriptionStatus {
  ACTIVE = 'نشط',
  EXPIRED = 'منتهي',
  CANCELLED = 'ملغي',
  PENDING = 'معلق',
}

export enum SubscriptionType {
  YEARLY = 'سنوي',
  MONTHLY = 'شهري',
  CUSTOM = 'مخصص',
}

export enum PaymentMethod {
  CREDIT_CARD = 'بطاقة ائتمان',
  BANK_TRANSFER = 'تحويل بنكي',
  CASH = 'نقدي',
  MADA = 'مدى',
  APPLE_PAY = 'Apple Pay',
  STC_PAY = 'STC Pay',
}

@Entity('subscriptions')
export class Subscription {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  userId: string;

  @Column({ nullable: true })
  propertyId?: string;

  @Column({ nullable: true })
  unitId?: string;

  @Column({ nullable: true })
  departmentSlug?: string;

  @Column({ type: 'json', default: [] })
  selectedDepartments: string[];

  @Column({ default: 0 })
  employeeSeats: number;

  @Column({
    type: 'enum',
    enum: SubscriptionType,
    default: SubscriptionType.YEARLY,
  })
  subscriptionType: SubscriptionType;

  @Column({ nullable: true })
  customPeriodMonths?: number;

  @Column('decimal', { precision: 10, scale: 2 })
  amount: number;

  @Column({ type: 'date' })
  startDate: Date;

  @Column({ type: 'date' })
  endDate: Date;

  @Column({
    type: 'enum',
    enum: PaymentMethod,
    nullable: true,
  })
  paymentMethod?: PaymentMethod;

  // Snapshot the selected duration so a delayed checkout keeps its original term.
  @Column({ type: 'integer', nullable: true })
  durationDays?: number | null;

  @Column({
    type: 'enum',
    enum: SubscriptionStatus,
    default: SubscriptionStatus.PENDING,
  })
  status: SubscriptionStatus;

  @Column({ type: 'text', nullable: true })
  notes?: string;

  @Column({ type: 'text', nullable: true })
  paymentReference?: string;

  @Column({ type: 'timestamp', nullable: true })
  paidAt?: Date;

  @Column({ default: false })
  autoRenew: boolean;

  @Column({ default: false })
  noExpiry: boolean;

  @Column({ type: 'timestamp', nullable: true })
  cancelledAt?: Date;

  @Column({ nullable: true })
  cancelledBy?: string;

  @Column({ type: 'text', nullable: true })
  cancellationReason?: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @ManyToOne(() => Property, { nullable: true })
  @JoinColumn({ name: 'propertyId' })
  property?: Property;

  @ManyToOne(() => Unit, { nullable: true })
  @JoinColumn({ name: 'unitId' })
  unit?: Unit;

  @Column({ nullable: true })
  packageId?: string;

  @ManyToOne(() => ManagementPackage, { nullable: true })
  @JoinColumn({ name: 'packageId' })
  managementPackage?: ManagementPackage;
}
