import type { Server } from "node:http";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { getRepositoryToken } from "@nestjs/typeorm";
import request from "supertest";
import { JwtAuthGuard } from "../common/guards/jwt.guard";
import { IdentityVerificationGuard } from "../common/guards/identity-verification.guard";
import { RolesGuard } from "../common/guards/roles.guard";
import { JwtStrategy } from "../common/guards/jwt.strategy";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "node:crypto";
import { Role, User } from "../user/user-entity";
import { Opinion } from "./entities/opinion.entity";
import { OpinionController } from "./opinion.controller";
import { OpinionService } from "./opinion.service";

describe("Feedback access", () => {
  let app: INestApplication<Server>;
  const secret = randomUUID();
  const jwt = new JwtService({ secret });
  const save = jest.fn((value: Opinion) => value);
  const feedback = { name: "Guest", message: "Local feedback check" };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [OpinionController],
      providers: [
        OpinionService,
        JwtStrategy,
        { provide: ConfigService, useValue: { get: () => secret } },
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOne: () => ({
              role: Role.USER,
              isActive: true,
              nafathVerifiedAt: new Date(),
            }),
          },
        },
        {
          provide: getRepositoryToken(Opinion),
          useValue: { create: (value: Opinion) => value, save },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    const reflector = app.get(Reflector);
    app.useGlobalGuards(
      new JwtAuthGuard(reflector),
      new IdentityVerificationGuard(reflector),
      new RolesGuard(reflector),
    );
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("accepts guest feedback without account fields", async () => {
    await request(app.getHttpServer())
      .post("/opinions")
      .send(feedback)
      .expect(201);
    expect(save).toHaveBeenCalledWith(feedback);
  });

  it.each([
    { isRead: true },
    { name: "  " },
    { email: "invalid" },
    { message: "a".repeat(5001) },
  ])("rejects invalid or privileged fields %#", async (extra) => {
    await request(app.getHttpServer())
      .post("/opinions")
      .send({ ...feedback, ...extra })
      .expect(400);
  });

  it("accepts a verified member without granting inbox access", async () => {
    const bearer = `Bearer ${jwt.sign({ sub: "member" })}`;
    const api = request(app.getHttpServer());
    await api
      .post("/opinions")
      .set("Authorization", bearer)
      .send(feedback)
      .expect(201);
    await api.get("/opinions").set("Authorization", bearer).expect(403);
    await api
      .patch("/opinions/1/read")
      .set("Authorization", bearer)
      .expect(403);
  });

  it("requires authentication for inbox actions", async () => {
    const api = request(app.getHttpServer());
    await api.get("/opinions").expect(401);
    await api.patch("/opinions/1/read").expect(401);
  });
});
