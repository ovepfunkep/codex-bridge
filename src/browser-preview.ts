import { z } from "zod";

const text = z.string().min(1).max(140);
const target = z.union([
  z.strictObject({ testId: text }),
  z.strictObject({ role: z.enum(["button", "link", "textbox", "tab", "checkbox", "heading", "combobox", "menuitem"]), name: text }),
  z.strictObject({ label: text }),
]);
const action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("click"), target }),
  z.strictObject({ kind: z.literal("fill"), target, value: z.string().max(1000) }),
  z.strictObject({ kind: z.literal("scroll"), deltaY: z.number().int().min(-1600).max(1600), target: target.optional() }),
  z.strictObject({ kind: z.literal("viewport"), width: z.number().int().min(300).max(1440), height: z.number().int().min(400).max(1200) }),
  z.strictObject({ kind: z.literal("theme"), color: z.enum(["light", "dark"]) }),
  z.strictObject({ kind: z.literal("inspect") }),
  z.strictObject({ kind: z.literal("screenshot") }),
]);

export const browserPreview = z.strictObject({
  device: z.enum(["desktop", "mobile"]).default("mobile"),
  theme: z.enum(["light", "dark"]).default("light"),
  fixture: z.enum(["blank", "synthetic-trainings"]).default("synthetic-trainings"),
  actions: z.array(action).min(1).max(24).refine((actions) =>
    actions.filter(({ kind }) => kind === "inspect").length <= 4 &&
    actions.filter(({ kind }) => kind === "screenshot").length <= 4, "Limit each run to four inspections and four screenshots."),
});
export type BrowserPreview = z.output<typeof browserPreview>;
