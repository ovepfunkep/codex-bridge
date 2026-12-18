import { z } from "zod";

const workflowFile = z.string().regex(/^[A-Za-z0-9_-]+\.ya?ml$/);
const workflowDigest = z.string().regex(/^[a-f0-9]{64}$/);

// sha256 is accepted only for compatibility with existing owner configurations.
// Workflow content is now bound to the exact release preview, not to an old pin.
export const releaseWorkflowPolicy = z.strictObject({
  file: workflowFile,
  sha256: workflowDigest.optional(),
});
type Policy = z.output<typeof releaseWorkflowPolicy>;

export function releaseWorkflowSnapshot(policy: Policy, actual: string) {
  return { path: ".github/workflows/" + policy.file, workflowSha256: workflowDigest.parse(actual) };
}

export function releaseWorkflowReceiptMatches(policy: Policy | undefined, receipt: {
  path: string; workflowSha256: string;
}) {
  return !!policy && receipt.path === ".github/workflows/" + policy.file &&
    workflowDigest.safeParse(receipt.workflowSha256).success;
}
