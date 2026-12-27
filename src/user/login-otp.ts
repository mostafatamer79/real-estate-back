import { UnauthorizedException } from "@nestjs/common";
import { Role, User } from "./user-entity";

// A new viewer can activate once. An ordinary login challenge never confers
// permission to reverse an administrative restriction.
export const signupOtp = (code: string) => "signup:" + code;

export function loginOtp(user: User, code: string) {
  if (user.isActive) return code;
  if (user.role === Role.VIEWER && user.otp?.startsWith("signup:")) {
    return signupOtp(code);
  }
  throw new UnauthorizedException("auth.account_inactive");
}
