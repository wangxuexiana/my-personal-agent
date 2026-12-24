import { createHash } from "node:crypto";

export const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const day = 86_400_000;
