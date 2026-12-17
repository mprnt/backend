export type ColorMode = 'bw' | 'color';
export type PageRange = 'all' | 'custom';
export type PrintSides = 'single' | 'double';
export type PaperSize = 'a4' | 'a3' | 'letter';
export type Orientation = 'portrait' | 'landscape';
export type PrintJobStatus =
  'pending' | 'queued' | 'printing' | 'completed' | 'failed' | 'cancelled';

export interface PrintSettings {
  colorMode: ColorMode;
  copies: number;
  pageRange: PageRange;
  customRange?: string;
  printSides: PrintSides;
  /** Catalogue code such as A4_GLOSSY. Preferred over paperSize when given. */
  paperType?: string;
  /** Legacy size-only selection, used when paperType is absent. */
  paperSize?: PaperSize;
  orientation: Orientation;
}

export interface PricingBreakdown {
  colorMode: string;
  printSides?: PrintSides;
  copies: number;
  pagesPerCopy: number;
  /** Per page for single-sided, per physical sheet for double-sided. */
  pricePerPage: number;
  /** What is charged per: a page, or a sheet when double-sided. */
  unit?: 'page' | 'sheet';
  /** Units charged across every copy, the figure the band was picked from. */
  units?: number;
  /** The band set the job was priced with, cheapest band first. */
  tiers?: Array<{ minUnits: number; pricePerUnit: number }>;
  subtotal: number;
}

export interface PricingResult {
  pricePerPage: number;
  logicalPages: number;
  physicalPages: number;
  totalPages: number;
  totalAmount: number;
  breakdown: PricingBreakdown;
}

export interface PrintJob {
  id: string;
  sessionId: string;
  documentId: string;
  kioskId: string;

  // Print settings
  colorMode: ColorMode;
  pageRange: PageRange;
  customRange?: string;
  copies: number;
  orientation: Orientation;
  paperSize: PaperSize;
  paperType?: string;
  printSides: PrintSides;

  // Pricing
  basePricePerPage: number;
  totalPages: number;
  totalAmount: number;

  // Status
  status: PrintJobStatus;
  errorMessage?: string;
  retryCount: number;

  // Timestamps
  createdAt: Date;
  queuedAt?: Date;
  startedPrintingAt?: Date;
  completedAt?: Date;

  // Tracking
  printedPages: number;
  printDurationSeconds?: number;
}

export interface CreatePrintJobParams {
  sessionId: string;
  documentId: string;
  kioskId: string;
  settings: PrintSettings;
}

export interface UpdatePrintJobSettingsParams {
  jobId: string;
  settings: Partial<PrintSettings>;
}
