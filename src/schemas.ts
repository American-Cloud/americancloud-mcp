import { z } from "zod";

/**
 * Shared zod field builders reused across tool groups. Every `list_*` tool
 * whose SDK request paginates spreads `pagination` into its input shape.
 */
export const page = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe("Page number, 1-indexed. Defaults to 1.");

export const pageSize = z
  .number()
  .int()
  .min(1)
  .max(500)
  .default(50)
  .describe("Items per page (max 500). Defaults to 50; pass page to fetch more.");

/** Spread into a list tool's input shape: `{ ...pagination }`. */
export const pagination = { page, pageSize };

/** The size of a new VM. create_vm and create_vm_from_snapshot use it. */
export const vmSpecs = z
  .object({
    vcpu: z.number().min(1).describe("Number of virtual CPUs."),
    memoryMb: z
      .number()
      .int()
      .min(1024)
      .describe("Memory in megabytes (minimum 1024, e.g. 2048 for 2 GB)."),
    rootDiskGb: z.number().int().min(30).describe("Root disk size in gigabytes (minimum 30)."),
  })
  .describe(
    "VM size. Must be within the chosen package's limits (see list_vm_packages for min/max).",
  );
