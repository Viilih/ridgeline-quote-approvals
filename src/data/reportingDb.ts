import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import { z } from "zod";

const MS_PER_HOUR = 1000 * 60 * 60;

const optionalString = z.preprocess(
  (val) => (typeof val === "string" && val.trim() === "" ? null : val),
  z.string().min(1).nullable(),
);

export const ExportMetadataSchema = z.object({
  source: z.string().min(1),
  exported_at: z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
    message: "exported_at must be a valid ISO-8601 timestamp",
  }),
  tables: z.array(z.string().min(1)),
  note: z.string().optional(),
});

export const ProductSchema = z.object({
  part_number: z.string().min(1),
  description: z.string().min(1),
  category: z.string().min(1),
  unit: z.string().min(1),
  list_price: z.coerce.number().nonnegative(),
  status: z.string().min(1),
  replaced_by: optionalString,
  primary_warehouse: z.string().min(1),
});

export const CustomerSchema = z.object({
  customer_id: z.string().min(1),
  name: z.string().min(1),
  region: z.string().min(1),
  pricing_tier: z.string().min(1),
});

export const ContractPriceSchema = z.object({
  customer_id: z.string().min(1),
  part_number: z.string().min(1),
  contract_price: z.coerce.number().nonnegative(),
  valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const ApproverSchema = z.object({
  approver_id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  region: z.string().min(1),
  backup_approver_id: optionalString,
  out_of_office_from: optionalString,
  out_of_office_to: optionalString,
});

export type ExportMetadata = z.infer<typeof ExportMetadataSchema>;
export type Product = Readonly<z.infer<typeof ProductSchema>>;
export type Customer = Readonly<z.infer<typeof CustomerSchema>>;
export type ContractPrice = Readonly<z.infer<typeof ContractPriceSchema>>;
export type Approver = Readonly<z.infer<typeof ApproverSchema>>;

export interface ReportingDbOptions {
  reportingDbDir: string;
  referenceNow: Date;
  maxExportAgeHours: number;
}

export interface ReportingDb {
  readonly metadata: Readonly<ExportMetadata>;
  readonly exportedAt: Date;
  readonly exportAgeHours: number;
  readonly maxExportAgeHours: number;
  readonly isExportStale: boolean;
  readonly products: readonly Product[];
  readonly customers: readonly Customer[];
  readonly contractPrices: readonly ContractPrice[];
  readonly approvers: readonly Approver[];
  readonly productsByPartNumber: ReadonlyMap<string, Product>;
  readonly customersById: ReadonlyMap<string, Customer>;
  readonly contractPricesByKey: ReadonlyMap<string, readonly ContractPrice[]>;
  readonly approversById: ReadonlyMap<string, Approver>;
  getContractPrices(customerId: string, partNumber: string): readonly ContractPrice[];
  getApproversByRole(role: string, region?: string): readonly Approver[];
}

function contractPriceKey(customerId: string, partNumber: string): string {
  return `${customerId}::${partNumber}`;
}

function readCsv<T>(filePath: string, schema: z.ZodType<T>): T[] {
  const content = readFileSync(filePath, "utf-8");
  const rows = parse(content, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  }) as Record<string, string>[];

  return rows.map((row) => Object.freeze(schema.parse(row)));
}

/**
 * Strictly read-only loader for the reporting_db/ nightly CSV export.
 * Never writes to reporting_db/ or SAP.
 */
export function loadReportingDb(options: ReportingDbOptions): ReportingDb {
  const { reportingDbDir, referenceNow, maxExportAgeHours } = options;

  const metadataRaw = readFileSync(join(reportingDbDir, "export_metadata.json"), "utf-8");
  const metadata = Object.freeze(ExportMetadataSchema.parse(JSON.parse(metadataRaw)));

  const exportedAt = new Date(metadata.exported_at);
  const exportAgeHours = (referenceNow.getTime() - exportedAt.getTime()) / MS_PER_HOUR;
  const isExportStale = exportAgeHours > maxExportAgeHours;

  const products = Object.freeze(readCsv(join(reportingDbDir, "products.csv"), ProductSchema));
  const customers = Object.freeze(readCsv(join(reportingDbDir, "customers.csv"), CustomerSchema));
  const contractPrices = Object.freeze(
    readCsv(join(reportingDbDir, "contract_prices.csv"), ContractPriceSchema),
  );
  const approvers = Object.freeze(readCsv(join(reportingDbDir, "approvers.csv"), ApproverSchema));

  const productsByPartNumber = new Map<string, Product>();
  for (const product of products) {
    productsByPartNumber.set(product.part_number, product);
  }

  const customersById = new Map<string, Customer>();
  for (const customer of customers) {
    customersById.set(customer.customer_id, customer);
  }

  const contractPricesMutable = new Map<string, ContractPrice[]>();
  for (const cp of contractPrices) {
    const key = contractPriceKey(cp.customer_id, cp.part_number);
    const list = contractPricesMutable.get(key) ?? [];
    list.push(cp);
    contractPricesMutable.set(key, list);
  }
  const contractPricesByKey = new Map<string, readonly ContractPrice[]>();
  for (const [key, list] of contractPricesMutable.entries()) {
    contractPricesByKey.set(key, Object.freeze(list));
  }

  const approversById = new Map<string, Approver>();
  for (const approver of approvers) {
    approversById.set(approver.approver_id, approver);
  }

  return Object.freeze({
    metadata,
    exportedAt,
    exportAgeHours,
    maxExportAgeHours,
    isExportStale,
    products,
    customers,
    contractPrices,
    approvers,
    productsByPartNumber,
    customersById,
    contractPricesByKey,
    approversById,
    getContractPrices(customerId: string, partNumber: string): readonly ContractPrice[] {
      return contractPricesByKey.get(contractPriceKey(customerId, partNumber)) ?? [];
    },
    getApproversByRole(role: string, region?: string): readonly Approver[] {
      return approvers.filter((approver) => {
        if (approver.role !== role) {
          return false;
        }
        if (region === undefined) {
          return true;
        }
        return approver.region === region || approver.region === "ALL";
      });
    },
  });
}
