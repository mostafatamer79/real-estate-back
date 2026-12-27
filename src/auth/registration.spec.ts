import { AuthService } from "./auth.service";
import { Role, User } from "../user/user-entity";
import { UserService } from "../user/user.service";
import { CreateUserDto } from "../user/create-user-dto";

function setup(existing?: Partial<User>) {
  const email = "member@example.test";
  let record = existing && { id: "member", email, ...existing };
  const users = Object.create(UserService.prototype) as UserService;
  const repository = {
    findOne: () => record && { ...record },
    create: (fields: Partial<User>) => ({ id: "member", isActive: false, ...fields }),
    save: (fields: Partial<User>) => (record = { ...record, ...fields, id: "member", email }),
    update: (where: Partial<User>, patch: Partial<User>) => {
      if (!record || Object.entries(where).some(([key, value]) => record![key] !== value)) {
        return { affected: 0 };
      }
      Object.assign(record, patch);
      return { affected: 1 };
    },
  };
  Object.assign(users, { userRepository: repository });
  const mail = { sendOtp: jest.fn<void, [User, string]>() };
  const auth = new AuthService(users, { sign: () => "token" } as never,
    { get: () => ({}) } as never, mail as never, { create: jest.fn() } as never);
  const register = (extra: Partial<CreateUserDto> = {}) => auth.register({ email, ...extra });
  return { register, auth, email, mail, account: () => record };
}

describe("email registration and account restrictions", () => {
  it("does not disable a returning account while waiting for email verification", async () => {
    const { register, account } = setup({ role: Role.BROKER, isActive: true });
    await register();
    expect(account()).toMatchObject({ isActive: true, role: Role.BROKER });
  });

  it("does not start a phone login through a second email", async () => {
    const { register, mail } = setup();
    await expect(register({ phone: "0501234567" })).rejects.toThrow("Phone OTP");
    expect(mail.sendOtp).not.toHaveBeenCalled();
  });

  it("keeps restricted users disabled across register, resend and verification", async () => {
    const { register, account, auth, email, mail } = setup({
      role: Role.VIEWER, isActive: false, otp: "123456", expireOtp: new Date(Date.now() + 60000),
    });
    await expect(register()).rejects.toThrow("inactive");
    await expect(auth.resetOtp(email)).rejects.toThrow("inactive");
    await expect(auth.verifyOtp(email, "123456")).rejects.toThrow("inactive");
    expect(account()?.isActive).toBe(false);
    expect(mail.sendOtp).not.toHaveBeenCalled();
  });

  it("keeps verified returning members active and accepts a replacement login code once", async () => {
    const { register, account, auth, email, mail } = setup({
      role: Role.BROKER, isActive: true, isVerified: true, nafathVerifiedAt: new Date(),
    });
    await register();
    const code = mail.sendOtp.mock.calls[0][1];
    await expect(auth.verifyOtp(email, code)).resolves.toMatchObject({
      user: { role: Role.BROKER, isActive: true, isVerified: true },
    });
    await expect(auth.verifyOtp(email, code)).rejects.toThrow("otp_not_set");
    expect(account()?.nafathVerifiedAt).toBeDefined();
  });

  it("activates only a new viewer after verification, including a resent code", async () => {
    const { register, account, auth, email, mail } = setup();
    await register({ role: Role.ADMIN });
    await auth.resetOtp(email);
    expect(account()).toMatchObject({ role: Role.VIEWER, isActive: false });
    const code = mail.sendOtp.mock.calls[1][1];
    const results = await Promise.allSettled([auth.verifyOtp(email, code), auth.verifyOtp(email, code)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(account()).toMatchObject({ role: Role.VIEWER, isActive: true, otp: null });
  });
});
