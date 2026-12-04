import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import type { ProviderDestination, ServiceGrant } from "../provider-profile";

export type ProviderInvitationDeliveryStatus =
  | "queued"
  | "sending"
  | "sent"
  | "failed";

@Entity("provider_invitations")
@Index("IDX_provider_invitations_token_hash", ["tokenHash"], { unique: true })
export class ProviderInvitation {
  @PrimaryGeneratedColumn("uuid")
  id: string;

  @Column({ type: "varchar", length: 320 })
  email: string;

  @Column({ type: "varchar", length: 32, default: "services" })
  destination: ProviderDestination;

  @Column({ type: "jsonb", default: () => "'[]'::jsonb" })
  requestedCategories: string[];

  @Column({ type: "jsonb", default: () => "'[]'::jsonb" })
  requestedServices: ServiceGrant[];

  @Column({ type: "varchar", length: 128, select: false })
  tokenHash: string;

  @Column({ type: "text", nullable: true, select: false })
  tokenCiphertext: string | null;

  @Column({ type: "uuid" })
  invitedBy: string;

  @Column({ type: "varchar", length: 16, default: "queued" })
  deliveryStatus: ProviderInvitationDeliveryStatus;

  @Column({ type: "integer", default: 0 })
  attemptCount: number;

  @Column({ type: "text", nullable: true })
  lastError: string | null;

  @Column({ type: "timestamptz", nullable: true })
  nextAttemptAt: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  leaseUntil: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  sentAt: Date | null;

  @Column({ type: "timestamptz" })
  expiresAt: Date;

  @Column({ type: "timestamptz", nullable: true })
  acceptedAt: Date | null;

  @Column({ type: "uuid", nullable: true })
  acceptedByUserId: string | null;

  @Column({ type: "timestamptz", nullable: true })
  revokedAt: Date | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt: Date;
}
