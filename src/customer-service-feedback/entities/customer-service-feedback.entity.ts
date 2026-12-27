import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export enum CustomerServiceContactMethod {
  EMAIL = 'email',
  PHONE = 'phone',
}

export enum CustomerServiceFeedbackStatus {
  NEW = 'new',
  REPLIED = 'replied',
  CUSTOMER_REPLIED = 'customer_replied',
  RESOLVED = 'resolved',
}

export enum CustomerServiceFeedbackType {
  COMPLAINT = 'complaint',
  INQUIRY = 'inquiry',
  SUGGESTION = 'suggestion',
}

@Entity('customer_service_feedback')
export class CustomerServiceFeedback {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 120 })
  name: string;

  @Column({ type: 'enum', enum: CustomerServiceContactMethod })
  contactMethod: CustomerServiceContactMethod;

  @Column({ type: 'varchar', length: 255, nullable: true })
  email?: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  phoneNumber?: string | null;

  @Column({ type: 'text' })
  question: string;

  @Column({ type: 'enum', enum: CustomerServiceFeedbackType, default: CustomerServiceFeedbackType.INQUIRY })
  type: CustomerServiceFeedbackType;

  @Column({ type: 'uuid', nullable: true })
  userId?: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  pagePath?: string | null;

  @Column({ type: 'enum', enum: CustomerServiceFeedbackStatus, default: CustomerServiceFeedbackStatus.NEW })
  status: CustomerServiceFeedbackStatus;

  @Column({ type: 'text', nullable: true })
  adminReply?: string | null;

  @Column({ type: 'timestamp', nullable: true })
  adminRepliedAt?: Date | null;

  @Column({ type: 'uuid', nullable: true })
  adminRepliedById?: string | null;

  @Column({ type: 'text', nullable: true })
  userReply?: string | null;

  @Column({ type: 'timestamp', nullable: true })
  userRepliedAt?: Date | null;

  @Column({ type: 'bigint', unique: true })
  registrationNumber: string;

  @Column({ type: 'bigint', unique: true, nullable: true })
  complaintNumber?: string | null;

  @Column({ type: 'bigint', unique: true, nullable: true })
  closureNumber?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  closedAt?: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
