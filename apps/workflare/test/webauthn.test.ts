import { describe, expect, it } from "vitest";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { newPasskey } from "./webauthn.ts";

describe("test passkey", () => {
  it("registers and asserts the way simplewebauthn expects", async () => {
    const pk = await newPasskey();
    const origin = "https://work.example";
    const reg = await generateRegistrationOptions({ rpName: "t", rpID: "work.example", userName: "u", attestationType: "none" });
    const r = await verifyRegistrationResponse({ response: await pk.register(reg, origin), expectedChallenge: reg.challenge, expectedOrigin: origin, expectedRPID: "work.example", requireUserVerification: true });
    expect(r.verified).toBe(true);
    const auth = await generateAuthenticationOptions({ rpID: "work.example", userVerification: "required" });
    const a = await verifyAuthenticationResponse({ response: await pk.assert(auth, origin), expectedChallenge: auth.challenge, expectedOrigin: origin, expectedRPID: "work.example", credential: r.registrationInfo!.credential, requireUserVerification: true });
    expect(a.verified).toBe(true);
  });
});
