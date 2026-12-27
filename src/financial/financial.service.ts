import { PROVIDER_USER_SELECT } from "../provider/provider-activation";
import {
  ForbiddenException,
  Injectable,
  BadRequestException,
  UnauthorizedException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, SelectQueryBuilder, In, ObjectLiteral } from "typeorm";
import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { existsSync } from "fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
import { promisify } from "util";
import {
  FinancialTransaction,
  TransactionType,
  TransactionStatus,
} from "./entities/financial-transaction.entity";
import { CreateTransactionDto } from "./dto/create-transaction.dto";
import { Invoice, InvoiceStatus } from "./entities/invoice.entity";
import { Commission, CommissionStatus } from "../commission/commission.entity";
import { PaymentMethod } from "./entities/financial-transaction.entity";
import { IsNull } from "typeorm";
import { deniedDepartment, isPropertyAccount, departmentAccess } from "../service/department-access";
import { User } from "../user/user-entity";
import { Booking, BookingStatus } from "../booking/entities/booking.entity";
import { ServiceRequest, PaidStatus } from "../service/service-request.entity";
import { PlacesService } from "../place/place.service";
import { SettingsService } from "../settings/settings.service";
import { walletBalance } from "./wallet-ledger";
import { invoiceServiceRequest } from "./invoice-service-request";
import {
  EMAIL_MARKETING_INVOICE_REFERENCE_TYPE,
  preparePaidAdCampaign,
  publishPaidAd,
} from "../marketing/publish-paid-ad";
import {
  PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE,
  fulfillProviderActivationInvoice,
  prepareProviderActivationInvoice,
} from "../provider/provider-activation-invoice";

const execFileAsync = promisify(execFile);

type ScanReportPlace = {
  id?: string;
  name?: string;
  type?: string;
  city?: string;
  latitude: number;
  longitude: number;
  distance?: number;
};

type ScanReportFile = {
  id: string;
  type: "scan_report_pdf" | "scan_report_excel";
  name: string;
  locationName?: string;
  url: string;
  date: Date;
  description: string;
};

@Injectable()
export class FinancialService {
  constructor(
    @InjectRepository(FinancialTransaction)
    private transactionRepository: Repository<FinancialTransaction>,
    @InjectRepository(Invoice)
    private invoiceRepository: Repository<Invoice>,
    @InjectRepository(Commission)
    private commissionRepository: Repository<Commission>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Booking)
    private bookingRepository: Repository<Booking>,
    @InjectRepository(ServiceRequest)
    private serviceRequestRepository: Repository<ServiceRequest>,
    private placesService: PlacesService,
    private settingsService: SettingsService,
  ) {}

  private isAdmin(user: any): boolean {
    return user?.role === "admin";
  }

  private eligibleCompany(account: User) {
    return !account.parentId && !this.isAdmin(account) &&
      !deniedDepartment(account, "finance") &&
      (isPropertyAccount(account.role) || departmentAccess(account, "finance"));
  }

  async listCompanies(actor: User) {
    if (!this.isAdmin(actor)) throw new ForbiddenException();
    const accounts = await this.userRepository.find({
      where: { parentId: IsNull() },
      select: ["id", "firstName", "lastName", "role", "departments", "departmentPermissions"],
      order: { firstName: "ASC", lastName: "ASC" },
    });
    return accounts.filter(account => this.eligibleCompany(account))
      .map(({ id, firstName, lastName }) => ({ id, name: [firstName, lastName].filter(Boolean).join(" ") }));
  }

  async companyOverview(actor: User, id: string) {
    if (!this.isAdmin(actor)) throw new ForbiddenException();
    const account = await this.userRepository.findOne({
      where: { id },
      select: ["id", "role", "parentId", "departments", "departmentPermissions"],
    });
    if (!account || !this.eligibleCompany(account)) throw new ForbiddenException();
    const scope = { userId: account.id, role: account.role };
    const [summary, transactions, invoices] = await Promise.all([
      this.getDashboardStats(scope), this.findAll(scope), this.getAllInvoices(scope),
    ]);
    const { totalSales, totalRentals, totalCommission, totalExpenses, netProfit, invoiceStats } = summary;
    return {
      summary: { totalSales, totalRentals, totalCommission, totalExpenses, netProfit, invoiceStats },
      transactions: transactions.map(({ id, type, description, amount, status, transactionDate }) =>
        ({ id, type, description, amount, status, transactionDate })),
      invoices: invoices.map(({ id, description, total, status, createdAt }) =>
        ({ id, description, amount: total, status, createdAt })),
    };
  }

  async assertUserAccess(actor: any, id: string) {
    if (!this.isAdmin(actor) && !(await this.getScopedUserIds(actor)).includes(id))
      throw new ForbiddenException();
  }

  private async getScopedUserIds(user: any): Promise<string[]> {
    const userId = user?.userId || user?.id;
    if (!userId) return [];
    if (this.isAdmin(user)) return [];
    const managedUsers = await this.userRepository.find({
      where: { parentId: userId } as any,
      select: ["id"] as any,
    });
    return [userId, ...managedUsers.map((u) => u.id)];
  }

  private async applyTransactionScope<T extends ObjectLiteral>(
    query: SelectQueryBuilder<T>,
    alias: string,
    user: any,
  ) {
    if (this.isAdmin(user)) return query;
    const ids = await this.getScopedUserIds(user);
    if (!ids.length) {
      query.andWhere("1 = 0");
      return query;
    }
    query.andWhere(
      `(${alias}.fromUserId IN (:...scopedIds) OR ${alias}.toUserId IN (:...scopedIds) OR ${alias}.workspaceUserId IN (:...scopedIds))`,
      { scopedIds: ids },
    );
    return query;
  }

  private async applyInvoiceScope<T extends ObjectLiteral>(
    query: SelectQueryBuilder<T>,
    alias: string,
    user: any,
  ) {
    if (this.isAdmin(user)) return query;
    const ids = await this.getScopedUserIds(user);
    if (!ids.length) {
      query.andWhere("1 = 0");
      return query;
    }
    query.andWhere(`${alias}.userId IN (:...scopedIds)`, { scopedIds: ids });
    return query;
  }

  private getUploadsRoot() {
    const isServerless =
      process.env.VERCEL ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.cwd().startsWith("/var/task");
    const basePath = isServerless ? "/tmp" : process.cwd();
    return join(basePath, "uploads");
  }

  private getUserScanReportsDir(userId: string) {
    return join(this.getUploadsRoot(), "scan-reports", userId);
  }

  private getPublicUploadUrl(...parts: string[]) {
    const path = `/uploads/${parts.map((part) => encodeURIComponent(part)).join("/")}`;
    const publicBase =
      process.env.PUBLIC_UPLOADS_URL ||
      process.env.PUBLIC_BASE_URL ||
      process.env.API_PUBLIC_URL;
    if (!publicBase) return path;
    return `${publicBase.replace(/\/+$/, "").replace(/\/api$/, "")}${path}`;
  }

  private sanitizeFilePart(value: string) {
    return (
      value
        .replace(/[\\/:*?"<>|]/g, " ")
        .replace(/\s+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80) || "scan-report"
    );
  }

  private prettifyScanReportLocationFromFile(name: string) {
    const withoutExt = name.replace(/\.(pdf|xls)$/i, "");
    const match = withoutExt.match(/^(.+)-\d{4}-\d{2}-\d{2}T/);
    if (!match) return "موقع غير محدد";
    return match[1].replace(/-/g, " ");
  }

  private async resolveReportImageSource(
    url?: string | null,
  ): Promise<string | undefined> {
    if (!url) return undefined;
    if (url.startsWith("data:image/")) return url;

    let cleanUrl = url;
    if (url.startsWith("http://") || url.startsWith("https://")) {
      if (url.includes("/uploads/")) {
        const idx = url.indexOf("/uploads/");
        const sub = url.slice(idx); // e.g. "/uploads/logo.png"
        const relative = decodeURIComponent(sub.replace(/^\/uploads\//, ""));
        const filePath = join(this.getUploadsRoot(), relative);
        if (existsSync(filePath)) {
          const data = await readFile(filePath);
          const ext = filePath.toLowerCase().endsWith(".png")
            ? "png"
            : filePath.toLowerCase().endsWith(".webp")
              ? "webp"
              : "jpeg";
          return `data:image/${ext};base64,${data.toString("base64")}`;
        }
      }

      // Dynamic HTTP fetch fallback
      try {
        const res = await fetch(url);
        if (res.ok) {
          const buffer = Buffer.from(await res.arrayBuffer());
          const contentType = res.headers.get("content-type") || "image/jpeg";
          return `data:${contentType};base64,${buffer.toString("base64")}`;
        }
      } catch (err) {
        console.error(`Failed to fetch report image from URL ${url}:`, err);
      }
      return url;
    }

    if (url.startsWith("/uploads/")) {
      const relative = decodeURIComponent(url.replace(/^\/uploads\//, ""));
      const filePath = join(this.getUploadsRoot(), relative);
      if (!existsSync(filePath)) return undefined;
      const data = await readFile(filePath);
      const ext = filePath.toLowerCase().endsWith(".png")
        ? "png"
        : filePath.toLowerCase().endsWith(".webp")
          ? "webp"
          : "jpeg";
      return `data:image/${ext};base64,${data.toString("base64")}`;
    }

    return undefined;
  }

  private async resolveSeederReportImage(
    fileName: string,
  ): Promise<string | undefined> {
    const candidates = [
      join(process.cwd(), "src", "seeders", fileName),
      join(process.cwd(), "dist", "seeders", fileName),
      join(__dirname, "..", "seeders", fileName),
      join(__dirname, "..", "..", "src", "seeders", fileName),
    ];

    for (const filePath of candidates) {
      if (!existsSync(filePath)) continue;
      const data = await readFile(filePath);
      const lower = filePath.toLowerCase();
      const ext = lower.endsWith(".png")
        ? "png"
        : lower.endsWith(".webp")
          ? "webp"
          : "jpeg";
      return `data:image/${ext};base64,${data.toString("base64")}`;
    }

    return undefined;
  }

  private escapeHtml(value: unknown) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  private calculateDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    const radius = 6371000;
    const toRad = (value: number) => (value * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return radius * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
  }

  private formatReportDate(date = new Date()) {
    return new Intl.DateTimeFormat("ar-SA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }

  private buildExcelReportHtml(params: {
    latitude: number;
    longitude: number;
    radius: number;
    places: ScanReportPlace[];
    generatedAt: Date;
  }) {
    const rows = params.places
      .map(
        (place, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${this.escapeHtml(place.name || "غير محدد")}</td>
        <td>${this.escapeHtml(place.type || "غير محدد")}</td>
        <td>${Math.round(place.distance || 0)}</td>
        <td>${Number(place.latitude).toFixed(6)}</td>
        <td>${Number(place.longitude).toFixed(6)}</td>
        <td>${this.escapeHtml(place.city || "")}</td>
      </tr>
    `,
      )
      .join("");

    return `<!doctype html>
      <html dir="rtl" lang="ar">
        <head>
          <meta charset="utf-8" />
          <style>
            body { font-family: Arial, Tahoma, sans-serif; direction: rtl; }
            table { border-collapse: collapse; width: 100%; }
            th, td { border: 1px solid #cbd5e1; padding: 8px; text-align: right; }
            th { background: #0f172a; color: #fff; }
            .meta td { background: #f8fafc; font-weight: bold; }
          </style>
        </head>
        <body>
          <h1>تقرير مسح المنطقة</h1>
          <table class="meta">
            <tr><td>تاريخ الإصدار</td><td>${this.escapeHtml(this.formatReportDate(params.generatedAt))}</td></tr>
            <tr><td>الإحداثيات</td><td>${params.latitude.toFixed(6)}, ${params.longitude.toFixed(6)}</td></tr>
            <tr><td>نطاق البحث</td><td>${params.radius.toLocaleString()} متر</td></tr>
            <tr><td>عدد المواقع</td><td>${params.places.length}</td></tr>
          </table>
          <br />
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>الاسم</th>
                <th>النوع</th>
                <th>المسافة بالمتر</th>
                <th>خط العرض</th>
                <th>خط الطول</th>
                <th>المدينة</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </body>
      </html>`;
  }

  private buildPdfReportHtml(params: {
    latitude: number;
    longitude: number;
    radius: number;
    places: ScanReportPlace[];
    generatedAt: Date;
    mapImage?: string;
    coverImage?: string;
    startImage?: string;
    endImage?: string;
    logoBlackImage?: string;
    logoWhiteImage?: string;
    locationName: string;
  }) {
    const total = params.places.length;
    const typeCounts = params.places.reduce<Record<string, number>>(
      (acc, place) => {
        const type = place.type || "غير محدد";
        acc[type] = (acc[type] || 0) + 1;
        return acc;
      },
      {},
    );
    const topTypes = Object.entries(typeCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);
    const nearest = [...params.places].sort(
      (a, b) => (a.distance || 0) - (b.distance || 0),
    );
    const nearest30 = nearest.slice(0, 10);
    const avgDistance = total
      ? Math.round(
          nearest.reduce((sum, place) => sum + Number(place.distance || 0), 0) /
            total,
        )
      : 0;
    const medianDistance = total
      ? Math.round(Number(nearest[Math.floor(total / 2)]?.distance || 0))
      : 0;
    const farthestDistance = total
      ? Math.round(Number(nearest[nearest.length - 1]?.distance || 0))
      : 0;
    const within500 = nearest.filter(
      (place) => Number(place.distance || 0) <= 500,
    ).length;
    const within1000 = nearest.filter(
      (place) => Number(place.distance || 0) <= 1000,
    ).length;
    const within2000 = nearest.filter(
      (place) => Number(place.distance || 0) <= 2000,
    ).length;
    const outside2000 = Math.max(0, total - within2000);
    const density =
      params.radius > 0
        ? Number(
            (total / (Math.PI * Math.pow(params.radius / 1000, 2))).toFixed(2),
          )
        : 0;
    const diversityScore = Math.min(
      100,
      Math.round((Object.keys(typeCounts).length / 18) * 100),
    );
    const accessibilityScore = Math.min(
      100,
      Math.round((within1000 / Math.max(total, 1)) * 100 + Math.min(total, 50)),
    );
    const serviceScore = Math.min(
      100,
      Math.round(
        diversityScore * 0.35 +
          accessibilityScore * 0.45 +
          Math.min(density * 4, 20),
      ),
    );
    const reportCode = `MS-${params.generatedAt.getTime().toString().slice(-8)}`;
    const escapedLocationName = this.escapeHtml(params.locationName);

    const topTypeRows = topTypes
      .map(
        ([type, count], index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${this.escapeHtml(type)}</td>
        <td>${count}</td>
        <td>${total ? ((count / total) * 100).toFixed(1) : "0.0"}%</td>
      </tr>
    `,
      )
      .join("");
    const nearestRows = nearest30
      .map(
        (place, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${this.escapeHtml(place.name || "غير محدد")}</td>
        <td>${this.escapeHtml(place.type || "غير محدد")}</td>
        <td>${Math.round(place.distance || 0)} م</td>
        <td>${this.escapeHtml(place.city || "-")}</td>
        <td>${Number(place.latitude).toFixed(5)}, ${Number(place.longitude).toFixed(5)}</td>
      </tr>
    `,
      )
      .join("");
    const appendixRows = nearest
      .slice(0, 22)
      .map(
        (place, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${this.escapeHtml(place.name || "غير محدد")}</td>
        <td>${this.escapeHtml(place.type || "غير محدد")}</td>
        <td>${Math.round(place.distance || 0)}</td>
        <td>${this.escapeHtml(place.city || "")}</td>
      </tr>
    `,
      )
      .join("");

    const barChart = topTypes
      .map(([type, count], index) => {
        const width = total
          ? Math.max(
              12,
              Math.round((count / Math.max(topTypes[0]?.[1] || 1, 1)) * 380),
            )
          : 0;
        const y = 28 + index * 22;
        return `
        <text x="585" y="${y + 13}" font-size="10" fill="#334155" text-anchor="end">${this.escapeHtml(type)}</text>
        <rect x="${190 + (380 - width)}" y="${y}" width="${width}" height="14" rx="6" fill="#0f172a"/>
        <text x="175" y="${y + 11}" font-size="10" fill="#0f172a" font-weight="700">${count}</text>
      `;
      })
      .join("");
    const ringChart = [
      { label: "0-500م", count: within500, color: "#16a34a" },
      { label: "0-1000م", count: within1000, color: "#2563eb" },
      { label: "0-2000م", count: within2000, color: "#f59e0b" },
      { label: "كامل النطاق", count: total, color: "#0f172a" },
    ]
      .map((bucket, index) => {
        const width = total
          ? Math.max(6, Math.round((bucket.count / total) * 420))
          : 0;
        const y = 44 + index * 54;
        return `
        <text x="560" y="${y + 18}" font-size="12" fill="#334155" text-anchor="end">${bucket.label}</text>
        <rect x="100" y="${y}" width="420" height="22" rx="11" fill="#e2e8f0"/>
        <rect x="${520 - width}" y="${y}" width="${width}" height="22" rx="11" fill="${bucket.color}"/>
        <text x="72" y="${y + 17}" font-size="11" fill="#0f172a" font-weight="800">${bucket.count}</text>
      `;
      })
      .join("");
    const mapDots = nearest
      .slice(0, 120)
      .map((place, index) => {
        const latDelta =
          (Number(place.latitude) - params.latitude) / (params.radius / 111000);
        const lngDelta =
          (Number(place.longitude) - params.longitude) /
          (params.radius / 111000);
        const x = Math.max(26, Math.min(574, 300 + lngDelta * 250));
        const y = Math.max(26, Math.min(289, 180 - latDelta * 130));
        const palette = ["#0f172a", "#2563eb", "#16a34a", "#f59e0b", "#dc2626"];
        return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${index < 20 ? 4 : 2.6}" fill="${palette[index % palette.length]}" opacity=".78"/>`;
      })
      .join("");
    const mapVisual = params.mapImage
      ? `<img src="${params.mapImage}" alt="Map Snapshot" style="width:100%; height:315px; object-fit:cover; display:block;" />`
      : `<svg width="100%" height="315" viewBox="0 0 640 315" xmlns="http://www.w3.org/2000/svg">
          <rect width="640" height="315" fill="#f8fafc"/>
          <circle cx="300" cy="210" r="70" fill="none" stroke="#e2e8f0" stroke-width="2"/>
          <circle cx="300" cy="210" r="140" fill="none" stroke="#e2e8f0" stroke-width="2"/>
          <circle cx="300" cy="210" r="210" fill="none" stroke="#e2e8f0" stroke-width="2"/>
          <line x1="300" y1="20" x2="300" y2="300" stroke="#e2e8f0" stroke-width="2"/>
          <line x1="40" y1="210" x2="600" y2="210" stroke="#e2e8f0" stroke-width="2"/>
          ${mapDots}
          <circle cx="300" cy="210" r="10" fill="#dc2626"/>
          <text x="300" y="198" font-size="12" fill="#0f172a" text-anchor="middle" font-weight="900">الموقع</text>
          <text x="300" y="300" font-size="11" fill="#64748b" text-anchor="middle">مخطط تمثيلي وليس صورة جوية حقيقية</text>
        </svg>`;
    const localAerialBlocks = nearest
      .slice(0, 36)
      .map((place, index) => {
        const col = index % 9;
        const row = Math.floor(index / 9);
        const baseX = 76 + col * 54 + row * 18;
        const baseY = 72 + row * 38 + col * 8;
        const distanceFactor = Math.max(
          0.25,
          1 -
            Math.min(Number(place.distance || 0), params.radius) /
              Math.max(params.radius, 1),
        );
        const height = Math.round(
          18 + distanceFactor * 72 + (index < 8 ? 18 : 0),
        );
        const palette = [
          "#2563eb",
          "#16a34a",
          "#f59e0b",
          "#dc2626",
          "#7c3aed",
          "#0f766e",
        ];
        const color = palette[index % palette.length];
        return `
        <g opacity=".92">
          <polygon points="${baseX},${baseY} ${baseX + 24},${baseY - 12} ${baseX + 48},${baseY} ${baseX + 24},${baseY + 14}" fill="#e2e8f0"/>
          <polygon points="${baseX},${baseY - height} ${baseX + 24},${baseY - height - 12} ${baseX + 48},${baseY - height} ${baseX + 24},${baseY - height + 14}" fill="${color}"/>
          <polygon points="${baseX},${baseY} ${baseX},${baseY - height} ${baseX + 24},${baseY - height + 14} ${baseX + 24},${baseY + 14}" fill="${color}" opacity=".78"/>
          <polygon points="${baseX + 48},${baseY} ${baseX + 48},${baseY - height} ${baseX + 24},${baseY - height + 14} ${baseX + 24},${baseY + 14}" fill="${color}" opacity=".55"/>
          ${index < 10 ? `<text x="${baseX + 24}" y="${baseY + 31}" font-size="8" fill="#334155" text-anchor="middle">${Math.round(place.distance || 0)}م</text>` : ""}
        </g>
      `;
      })
      .join("");
    const localAerialRoads = [0, 1, 2, 3, 4]
      .map(
        (row) => `
      <path d="M${36 + row * 34} ${84 + row * 32} L${550 + row * 16} ${170 + row * 32}" stroke="#e2e8f0" stroke-width="10" stroke-linecap="round" opacity=".82"/>
      <path d="M${42 + row * 34} ${84 + row * 32} L${556 + row * 16} ${170 + row * 32}" stroke="#f8fafc" stroke-width="2" stroke-dasharray="10 12" opacity=".9"/>
    `,
      )
      .join("");
    const aerialVisual = `<svg width="100%" height="250" viewBox="0 0 640 250" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="aerialSky" x1="0" x2="1" y1="0" y2="1">
          <stop offset="0%" stop-color="#f8fafc"/>
          <stop offset="52%" stop-color="#e2e8f0"/>
          <stop offset="100%" stop-color="#f8fafc"/>
        </linearGradient>
      </defs>
      <rect width="640" height="250" fill="url(#aerialSky)"/>
      <polygon points="24,198 300,52 620,178 338,240" fill="#e2e8f0" opacity=".72"/>
      <polygon points="74,182 305,72 560,176 330,224" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
      ${localAerialRoads}
      ${localAerialBlocks}
      <g>
        <circle cx="312" cy="150" r="18" fill="#dc2626" opacity=".2"/>
        <circle cx="312" cy="150" r="8" fill="#dc2626"/>
        <text x="312" y="135" font-size="12" fill="#0f172a" text-anchor="middle" font-weight="900">المركز</text>
      </g>
      <text x="600" y="32" font-size="12" fill="#0f172a" text-anchor="end" font-weight="900">مشهد جوي 3D مولد محلياً</text>
      <text x="600" y="52" font-size="9" fill="#64748b" text-anchor="end">ارتفاع المباني يعكس قرب وكثافة الخدمات المرصودة</text>
    </svg>`;
    const scoreBars = [
      ["درجة الجاذبية الخدمية", serviceScore],
      ["تنوع الخدمات", diversityScore],
      ["سهولة الوصول", accessibilityScore],
      ["كثافة الخدمات", Math.min(100, Math.round(density * 5))],
    ]
      .map(([label, value]: any, index) => {
        const y = 34 + index * 32;
        const width = Math.round((Number(value) / 100) * 390);
        return `
        <text x="560" y="${y + 14}" font-size="11" fill="#334155" text-anchor="end">${label}</text>
        <rect x="120" y="${y}" width="390" height="18" rx="9" fill="#e2e8f0"/>
        <rect x="${510 - width}" y="${y}" width="${width}" height="18" rx="9" fill="#0f172a"/>
        <text x="82" y="${y + 14}" font-size="11" fill="#0f172a" font-weight="900">${value}%</text>
      `;
      })
      .join("");
    const isoBars = topTypes
      .slice(0, 8)
      .map(([type, count], index) => {
        const x = 70 + (index % 4) * 125;
        const y = 270 + Math.floor(index / 4) * 110;
        const h = Math.max(
          28,
          Math.min(
            150,
            Math.round((count / Math.max(topTypes[0]?.[1] || 1, 1)) * 150),
          ),
        );
        const color = [
          "#0f172a",
          "#2563eb",
          "#16a34a",
          "#f59e0b",
          "#dc2626",
          "#7c3aed",
          "#0f766e",
          "#334155",
        ][index % 8];
        return `
        <polygon points="${x},${y} ${x + 46},${y - 22} ${x + 92},${y} ${x + 46},${y + 24}" fill="#e2e8f0"/>
        <polygon points="${x},${y - h} ${x + 46},${y - h - 22} ${x + 92},${y - h} ${x + 46},${y - h + 24}" fill="${color}"/>
        <polygon points="${x},${y} ${x},${y - h} ${x + 46},${y - h + 24} ${x + 46},${y + 24}" fill="${color}" opacity=".78"/>
        <polygon points="${x + 92},${y} ${x + 92},${y - h} ${x + 46},${y - h + 24} ${x + 46},${y + 24}" fill="${color}" opacity=".55"/>
        <text x="${x + 46}" y="${y + 48}" font-size="9" fill="#334155" text-anchor="middle">${this.escapeHtml(type)}</text>
        <text x="${x + 46}" y="${y - h - 30}" font-size="11" fill="#0f172a" text-anchor="middle" font-weight="900">${count}</text>
      `;
      })
      .join("");
    const matchesKeywords = (place: ScanReportPlace, keywords: string[]) => {
      const text = `${place.type || ""} ${place.name || ""}`.toLowerCase();
      return keywords.some((keyword) => text.includes(keyword.toLowerCase()));
    };
    const serviceGroups = [
      {
        label: "تعليم",
        keywords: [
          "school",
          "university",
          "college",
          "education",
          "مدرس",
          "جامعة",
          "كلية",
          "تعليم",
        ],
        ideal: 5,
        note: "يرفع ملاءمة السكن العائلي وطول مدة الإشغال.",
      },
      {
        label: "صحة",
        keywords: [
          "hospital",
          "clinic",
          "pharmacy",
          "medical",
          "health",
          "مستشفى",
          "عيادة",
          "صيدلية",
          "طبي",
          "صحة",
        ],
        ideal: 4,
        note: "مهم للطلب السكني اليومي وتقليل مخاطر الموقع.",
      },
      {
        label: "تجزئة وخدمات يومية",
        keywords: [
          "mall",
          "market",
          "store",
          "supermarket",
          "shop",
          "retail",
          "مول",
          "سوق",
          "متجر",
          "سوبر",
          "تجزئة",
        ],
        ideal: 7,
        note: "يدعم الحركة اليومية وقابلية التأجير التجاري.",
      },
      {
        label: "مطاعم وضيافة",
        keywords: [
          "restaurant",
          "cafe",
          "coffee",
          "food",
          "hotel",
          "مطعم",
          "كافيه",
          "قهوة",
          "فندق",
        ],
        ideal: 6,
        note: "يرفع حيوية الموقع ومؤشر الزيارات المتكررة.",
      },
      {
        label: "نقل ووصول",
        keywords: [
          "metro",
          "station",
          "bus",
          "parking",
          "transport",
          "محطة",
          "مترو",
          "مواقف",
          "نقل",
        ],
        ideal: 3,
        note: "يؤثر مباشرة على سهولة الوصول وقيمة الاستخدام.",
      },
      {
        label: "بنوك وخدمات مالية",
        keywords: ["bank", "atm", "finance", "بنك", "صراف", "مالي"],
        ideal: 3,
        note: "مفيد للمكاتب والتجارة والخدمات المهنية.",
      },
      {
        label: "ترفيه ومساحات عامة",
        keywords: [
          "park",
          "gym",
          "cinema",
          "entertainment",
          "sport",
          "حديقة",
          "نادي",
          "سينما",
          "ترفيه",
          "رياضة",
        ],
        ideal: 4,
        note: "يدعم جودة الحياة وجاذبية الإقامة.",
      },
      {
        label: "ديني ومجتمعي",
        keywords: ["mosque", "church", "community", "مسجد", "كنيسة", "مجتمع"],
        ideal: 3,
        note: "يعزز قابلية السكن والاندماج المجتمعي.",
      },
    ];
    const serviceGroupSummary = serviceGroups.map((group) => {
      const matched = nearest.filter((place) =>
        matchesKeywords(place, group.keywords),
      );
      const closest = matched.length
        ? Math.min(...matched.map((place) => Number(place.distance || 0)))
        : null;
      const score = Math.min(
        100,
        Math.round((matched.length / group.ideal) * 100),
      );
      return { ...group, count: matched.length, closest, score };
    });
    const serviceGroupRows = serviceGroupSummary
      .map(
        (group, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${group.label}</td>
        <td>${group.count}</td>
        <td>${group.closest === null ? "غير متاح" : `${Math.round(group.closest)} م`}</td>
        <td>${group.score}%</td>
        <td>${group.note}</td>
      </tr>
    `,
      )
      .join("");
    const proximityScore = Math.min(
      100,
      Math.round(
        (total ? (within500 / total) * 65 : 0) +
          (total ? (within1000 / total) * 35 : 0),
      ),
    );
    const evidenceScore =
      total >= 90
        ? 100
        : total >= 60
          ? 90
          : total >= 35
            ? 78
            : total >= 18
              ? 62
              : total >= 8
                ? 45
                : 25;
    const concentrationShare = total
      ? Math.round(((topTypes[0]?.[1] || 0) / total) * 100)
      : 0;
    const balanceScore = Math.max(
      0,
      100 - Math.max(0, concentrationShare - 25) * 2,
    );
    const decisionScore = Math.min(
      100,
      Math.round(
        serviceScore * 0.3 +
          diversityScore * 0.2 +
          proximityScore * 0.2 +
          evidenceScore * 0.15 +
          balanceScore * 0.15,
      ),
    );
    const decisionBand =
      decisionScore >= 80
        ? "قوي للقرار"
        : decisionScore >= 65
          ? "جيد مع تحقق ميداني"
          : decisionScore >= 50
            ? "متوسط يحتاج مقارنة"
            : "ضعيف حالياً";
    const decisionRows = [
      {
        factor: "قوة الخدمات المحيطة",
        weight: "30%",
        value: `${serviceScore}%`,
        read:
          serviceScore >= 75
            ? "داعمة بقوة"
            : serviceScore >= 45
              ? "متوسطة"
              : "محدودة",
      },
      {
        factor: "تنوع التصنيفات",
        weight: "20%",
        value: `${diversityScore}%`,
        read:
          Object.keys(typeCounts).length >= 12
            ? "تنوع واسع"
            : Object.keys(typeCounts).length >= 7
              ? "تنوع مقبول"
              : "تنوع منخفض",
      },
      {
        factor: "القرب وسهولة الوصول",
        weight: "20%",
        value: `${proximityScore}%`,
        read:
          within1000 >= Math.ceil(total * 0.45)
            ? "وصول سريع"
            : "يحتاج فحص الطرق",
      },
      {
        factor: "قوة عينة البيانات",
        weight: "15%",
        value: `${evidenceScore}%`,
        read: total >= 35 ? "عينة جيدة" : "العينة تحتاج توسعة",
      },
      {
        factor: "توازن السوق المحيط",
        weight: "15%",
        value: `${balanceScore}%`,
        read: concentrationShare > 45 ? "تركيز مرتفع" : "توازن مقبول",
      },
    ]
      .map(
        (item) => `
      <tr><td>${item.factor}</td><td>${item.weight}</td><td>${item.value}</td><td>${item.read}</td></tr>
    `,
      )
      .join("");
    const riskClass = (level: string) =>
      level === "مرتفع"
        ? "risk-high"
        : level === "متوسط"
          ? "risk-mid"
          : "risk-low";
    const risks = [
      {
        name: "مخاطر نقص البيانات",
        signal: `${total} موقع مرصود`,
        level: total < 15 ? "مرتفع" : total < 35 ? "متوسط" : "منخفض",
        action: "توسيع نصف القطر أو إعادة المسح قبل اعتماد قرار نهائي.",
      },
      {
        name: "مخاطر الاعتماد على تصنيف واحد",
        signal: `أكبر تصنيف يمثل ${concentrationShare}%`,
        level:
          concentrationShare > 50
            ? "مرتفع"
            : concentrationShare > 35
              ? "متوسط"
              : "منخفض",
        action: "مراجعة الطلب الحقيقي على التصنيف المسيطر ومقارنته بالمنافسين.",
      },
      {
        name: "مخاطر ضعف الوصول القريب",
        signal: `${within500} موقع داخل 500م`,
        level:
          within500 < Math.max(3, Math.ceil(total * 0.08))
            ? "مرتفع"
            : within500 < Math.ceil(total * 0.18)
              ? "متوسط"
              : "منخفض",
        action: "التحقق من المشي، المداخل، المواقف، والطرق الفعلية.",
      },
      {
        name: "مخاطر نقص الخدمات الأساسية",
        signal: `${serviceGroupSummary.filter((group) => group.score >= 60).length} مجموعات قوية من ${serviceGroupSummary.length}`,
        level:
          serviceGroupSummary.filter((group) => group.score >= 60).length < 3
            ? "مرتفع"
            : serviceGroupSummary.filter((group) => group.score >= 60).length <
                5
              ? "متوسط"
              : "منخفض",
        action: "تحديد فجوات الصحة والتعليم والتجزئة قبل اختيار الاستخدام.",
      },
    ];
    const riskRows = risks
      .map(
        (risk) => `
      <tr>
        <td>${risk.name}</td>
        <td>${risk.signal}</td>
        <td><span class="risk-pill ${riskClass(risk.level)}">${risk.level}</span></td>
        <td>${risk.action}</td>
      </tr>
    `,
      )
      .join("");
    const residentialScore = Math.round(
      ((serviceGroupSummary.find((group) => group.label === "تعليم")?.score ||
        0) +
        (serviceGroupSummary.find((group) => group.label === "صحة")?.score ||
          0) +
        (serviceGroupSummary.find(
          (group) => group.label === "تجزئة وخدمات يومية",
        )?.score || 0) +
        diversityScore) /
        4,
    );
    const commercialScore = Math.round(
      ((serviceGroupSummary.find(
        (group) => group.label === "تجزئة وخدمات يومية",
      )?.score || 0) +
        (serviceGroupSummary.find((group) => group.label === "مطاعم وضيافة")
          ?.score || 0) +
        (serviceGroupSummary.find((group) => group.label === "نقل ووصول")
          ?.score || 0) +
        proximityScore) /
        4,
    );
    const officeScore = Math.round(
      ((serviceGroupSummary.find((group) => group.label === "بنوك وخدمات مالية")
        ?.score || 0) +
        (serviceGroupSummary.find((group) => group.label === "مطاعم وضيافة")
          ?.score || 0) +
        (serviceGroupSummary.find((group) => group.label === "نقل ووصول")
          ?.score || 0) +
        balanceScore) /
        4,
    );
    const mixedUseScore = Math.round(
      (residentialScore + commercialScore + officeScore + serviceScore) / 4,
    );
    const fitRows = [
      {
        use: "سكني عائلي",
        score: residentialScore,
        reason: "يقيس التعليم والصحة والخدمات اليومية وتنوع البيئة.",
      },
      {
        use: "تجاري يومي",
        score: commercialScore,
        reason: "يقيس التجزئة والمطاعم والنقل والقرب من الحركة.",
      },
      {
        use: "مكاتب وخدمات مهنية",
        score: officeScore,
        reason: "يقيس البنوك والضيافة والنقل وتوازن السوق.",
      },
      {
        use: "مختلط الاستخدام",
        score: mixedUseScore,
        reason: "يجمع بين السكني والتجاري والخدمي.",
      },
    ]
      .sort((a, b) => b.score - a.score)
      .map(
        (item) => `
      <tr><td>${item.use}</td><td>${item.score}%</td><td>${item.score >= 75 ? "ملائم جداً" : item.score >= 55 ? "ملائم بشروط" : "يحتاج حذر"}</td><td>${item.reason}</td></tr>
    `,
      )
      .join("");
    const gapRows =
      serviceGroupSummary
        .filter((group) => group.score < 65)
        .sort((a, b) => a.score - b.score)
        .slice(0, 6)
        .map(
          (group) => `
        <tr>
          <td>${group.label}</td>
          <td>${group.count}</td>
          <td>${group.score}%</td>
          <td>${group.score < 35 ? "فجوة واضحة يمكن أن تصبح فرصة إذا كان الطلب مثبتاً." : "فجوة متوسطة تحتاج مقارنة مع المناطق البديلة."}</td>
        </tr>
      `,
        )
        .join("") ||
      '<tr><td colspan="4">لا توجد فجوات كبيرة ظاهرة ضمن المجموعات الأساسية.</td></tr>';

    const recommendation =
      serviceScore >= 75
        ? "الموقع يظهر قوة خدمية مرتفعة وتنوعاً جيداً ضمن نطاق المسح، مما يدعم الاستخدامات السكنية/التجارية ذات الاعتماد على الوصول السريع للخدمات."
        : serviceScore >= 45
          ? "الموقع متوسط الجاذبية الخدمية ويحتاج إلى تقييم نوعية الخدمات الأقرب قبل اتخاذ قرار نهائي."
          : "الموقع منخفض نسبياً في كثافة أو تنوع الخدمات ضمن النطاق الحالي، وينصح بتوسيع نطاق المقارنة أو مراجعة بدائل قريبة.";

    const pageHeader = (title: string) => `
      <div class="letterhead">
        <div class="letterhead-meta">
          <span>${this.formatReportDate(params.generatedAt)}</span>
          <span class="letterhead-sep">•</span>
          <span>${escapedLocationName}</span>
        </div>
        ${!params.coverImage && params.logoBlackImage ? `<img src="${params.logoBlackImage}" alt="logo" class="letterhead-logo" />` : ""}
      </div>
      <h2 class="page-title">${title}</h2>
    `;
    const pageFooter = (label: string, page: string) => `
      <div class="footer">
        <span class="footer-right">${label}</span>
        <span class="footer-center">${page}</span>
        <span class="footer-left">${params.logoBlackImage ? `<img src="${params.logoBlackImage}" alt="logo" />` : "DigitalBrokerage"}</span>
      </div>
    `;

    return `<!doctype html>
      <html dir="rtl" lang="ar">
        <head>
          <meta charset="utf-8" />
          <style>
            @import url('https://fonts.googleapis.com/css2?family=Cairo:wght@300;400;600;700;800;900&display=swap');
            @page { size: A4; margin: 0; }
            * { box-sizing: border-box; }
            body { margin: 0; font-family: 'Cairo', Arial, Tahoma, sans-serif; color: #0f172a; background: #fff; direction: rtl; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            .page { width: 210mm; min-height: 297mm; padding: 128px 44px 64px; position: relative; background: #fff; background-image: var(--page-bg, none); background-size: 100% 100%; background-repeat: no-repeat; }
            .page.major { break-before: page; }
            .page > * { position: relative; z-index: 1; }
            .keep { break-inside: avoid; }

            .artwork-page { padding: 0; background: #0f172a; background-image: none; min-height: 297mm; }
            .artwork-img { width: 210mm; height: 297mm; object-fit: cover; display: block; }
            .artwork-overlay { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(15,23,42,.88) 0%, rgba(15,23,42,.75) 50%, rgba(30,41,59,.85) 100%); display: flex; align-items: center; justify-content: center; }
            .artwork-welcome { text-align: center; color: #fff; padding: 40px; }
            .artwork-brand { font-size: 12px; font-weight: 900; letter-spacing: 1px; margin-bottom: 14px; opacity: .9; }
            .artwork-title { font-size: 28px; font-weight: 900; margin-bottom: 8px; }
            .artwork-location { font-size: 16px; font-weight: 700; color: #e2e8f0; margin-bottom: 16px; }
            .artwork-stats { display: flex; justify-content: center; gap: 14px; margin-bottom: 14px; }
            .artwork-stat { background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.15); border-radius: 14px; padding: 10px 16px; }
            .artwork-stat span { display: block; font-size: 9px; color: #94a3b8; margin-bottom: 3px; font-weight: 700; }
            .artwork-stat strong { font-size: 16px; font-weight: 800; }

            .letterhead { position: absolute; top: 0; left: 0; right: 0; height: 92px; padding: 18px 44px 0; display: flex; align-items: flex-start; justify-content: space-between; }
            .letterhead-meta { display: flex; align-items: center; gap: 8px; font-size: 10px; color: #475569; font-weight: 700; }
            .letterhead-sep { color: #cbd5e1; }
            .letterhead-logo { height: 26px; object-fit: contain; }
            .page-title { margin: 0 0 10px; font-size: 14px; font-weight: 800; color: #0f172a; }

            .footer { position: absolute; bottom: 10px; left: 44px; right: 44px; height: 42px; display: flex; justify-content: space-between; align-items: center; font-size: 9px; color: #64748b; font-weight: 600; }
            .footer-right { font-weight: 700; color: #0f172a; }
            .footer-center { font-size: 11px; font-weight: 800; color: #0f172a; }
            .footer-left { display: flex; align-items: center; gap: 8px; }
            .footer-left img { height: 12px; object-fit: contain; }
            .artwork-coords { font-family: monospace; font-size: 12px; color: #94a3b8; margin-bottom: 6px; }
            .artwork-date { font-size: 10px; color: #64748b; font-weight: 600; }
            .artwork-overlay-end { position: absolute; left: 0; right: 0; top: 58%; display: flex; justify-content: center; }
            .artwork-end-minimal { text-align: center; color: #fff; background: rgba(15,23,42,.96); border: 1px solid rgba(255,255,255,.25); border-radius: 20px; padding: 18px 40px; min-width: 300px; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); box-shadow: 0 12px 40px rgba(0,0,0,.4); }
            .artwork-end-title { font-size: 16px; font-weight: 800; margin-bottom: 6px; }
            .artwork-end-location { font-size: 11px; font-weight: 700; color: #e2e8f0; margin-bottom: 6px; }
            .artwork-end-meta { font-size: 10px; color: #94a3b8; font-weight: 600; }

            .section-title { font-size: 12px; font-weight: 800; color: #0f172a; margin: 0 0 8px; }
            .muted { color: #64748b; line-height: 1.6; font-size: 10px; }
            .notice { background: #f8fafc; border: 1px solid #e2e8f0; border-right: 4px solid #0f172a; border-radius: 14px; padding: 10px; line-height: 1.65; color: #334155; font-size: 10px; }
            .small-list { margin: 0; padding-right: 18px; color: #334155; line-height: 1.75; font-size: 10px; }
            hr.divider { border: none; border-top: 1px solid #e2e8f0; margin: 14px 0; }

            .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 14px; }
            .stat { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 10px; min-height: 54px; text-align: center; }
            .stat span { display: block; color: #64748b; font-size: 9px; margin-bottom: 4px; font-weight: 700; }
            .stat strong { display: block; font-size: 16px; color: #0f172a; font-weight: 800; }
            .large-number { font-size: 20px; font-weight: 800; color: #0f172a; letter-spacing: -1px; }
            .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
            .panel { border: 1px solid #e2e8f0; background: #fff; border-radius: 16px; padding: 12px; }
            .panel.dark { background: #0f172a; color: #fff; border-color: #0f172a; }
            .panel.dark .section-title { color: #fff !important; }
            .panel.dark .small-list { color: #e2e8f0; }

            table { width: 100%; border-collapse: separate; border-spacing: 0; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; margin-top: 8px; font-size: 9px; }
            th { background: #0f172a; color: #fff; padding: 7px 9px; text-align: right; font-weight: 700; font-size: 9px; }
            td { border-bottom: 1px solid #e2e8f0; padding: 6px 9px; color: #334155; font-size: 9px; }
            tr:last-child td { border-bottom: none; }
            tr:nth-child(even) td { background: #f8fafc; }
            .agenda { border: none !important; border-radius: 0 !important; }
            .agenda tbody tr { border-bottom: 1px dashed #e2e8f0; }
            .agenda tbody tr:last-child { border-bottom: none; }
            .agenda td { border: none !important; background: none !important; padding: 4px 0; font-size: 10px; font-weight: 600; color: #1e293b; }
            .agenda td:first-child { color: #2563eb; width: 36px; font-weight: 800; }

            .diagram { width: 100%; border: 1px solid #e2e8f0; border-radius: 16px; background: #f8fafc; overflow: hidden; margin-top: 10px; }
            .visual-caption { display: grid; grid-template-columns: 1.2fr .8fr; gap: 10px; margin-top: 10px; }
            .explain-card { border: 1px solid #e2e8f0; border-radius: 14px; background: #fff; padding: 10px 12px; }
            .explain-card h4 { margin: 0 0 4px; color: #0f172a; font-size: 11px; font-weight: 800; }
            .explain-card p { margin: 0; color: #64748b; font-size: 9.5px; line-height: 1.6; }
            .legend-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
            .legend-item { display: flex; align-items: center; gap: 5px; color: #334155; font-size: 9px; font-weight: 700; }
            .legend-dot { width: 8px; height: 8px; border-radius: 999px; display: inline-block; }

            .metric-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
            .metric { border: 1px solid #e2e8f0; border-top: 4px solid #2563eb; border-radius: 14px; padding: 10px; background: #fff; min-height: 82px; }
            .metric:nth-child(2) { border-top-color: #dc2626; }
            .metric:nth-child(3) { border-top-color: #16a34a; }
            .metric:nth-child(4) { border-top-color: #f59e0b; }
            .metric:nth-child(5) { border-top-color: #7c3aed; }
            .metric:nth-child(6) { border-top-color: #64748b; }
            .metric span { display: block; color: #64748b; font-size: 9px; font-weight: 700; margin-bottom: 5px; }
            .metric strong { display: block; color: #0f172a; font-size: 18px; font-weight: 800; }
            .metric p { margin: 5px 0 0; color: #64748b; font-size: 9px; line-height: 1.45; font-weight: 600; }

            .decision-hero { display: grid; grid-template-columns: 140px 1fr; gap: 12px; align-items: stretch; margin-bottom: 14px; }
            .decision-score { border-radius: 18px; background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); color: #fff; padding: 14px; text-align: center; }
            .decision-score span { display: block; color: #94a3b8; font-size: 9px; font-weight: 700; margin-bottom: 6px; }
            .decision-score strong { display: block; font-size: 32px; font-weight: 800; line-height: 1; color: #2563eb; }
            .decision-score p { margin: 6px 0 0; color: #e2e8f0; font-size: 10px; font-weight: 700; }
            .score-note { border: 1px solid #e2e8f0; border-radius: 18px; padding: 14px; background: #f8fafc; line-height: 1.65; color: #334155; font-size: 10px; }

            .risk-pill { display: inline-block; min-width: 56px; text-align: center; border-radius: 999px; padding: 3px 9px; font-size: 9px; font-weight: 700; border: 1px solid #e2e8f0; }
            .risk-low { color: #16a34a; background: #f8fafc; border-color: #16a34a; }
            .risk-mid { color: #f59e0b; background: #f8fafc; border-color: #f59e0b; }
            .risk-high { color: #dc2626; background: #f8fafc; border-color: #dc2626; }

            .rec { font-size: 11px; line-height: 1.65; font-weight: 600; background: #f8fafc; border: 1px solid #e2e8f0; border-right: 5px solid #2563eb; border-radius: 14px; padding: 14px; color: #0f172a; }

            .cover { background: linear-gradient(180deg, #0f172a 0%, #1e293b 100%); color: #fff; padding: 0; display: flex; flex-direction: column; }
            .cover-bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 0; }
            .cover-overlay { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(15,23,42,.88) 0%, rgba(15,23,42,.72) 50%, rgba(30,41,59,.85) 100%); z-index: 1; }
            .cover-frame { position: absolute; inset: 28px; border: 1px solid rgba(255,255,255,.14); border-radius: 24px; z-index: 2; pointer-events: none; }
            .cover-content { position: relative; z-index: 3; padding: 36px 44px; flex: 1; display: flex; flex-direction: column; justify-content: flex-start; }
            .cover-top { display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 40px; }
            .cover-logo { height: 40px; object-fit: contain; }
            .cover-brand { font-size: 14px; font-weight: 900; letter-spacing: 1px; }
            .ai-badge { display: inline-flex; align-items: center; gap: 8px; border-radius: 999px; background: rgba(22,163,74,.12); color: #16a34a; border: 1px solid rgba(22,163,74,.35); padding: 5px 10px; font-size: 9px; font-weight: 800; }
            .cover-hero { }
            .cover .eyebrow { color: #94a3b8; font-size: 10px; font-weight: 800; margin-bottom: 6px; letter-spacing: 1px; }
            .cover .title { font-size: 30px; line-height: 1.15; font-weight: 900; margin: 0 0 8px; }
            .cover .subtitle { color: #e2e8f0; font-size: 12px; line-height: 1.6; max-width: 620px; margin: 0; }
            .cover-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-top: 20px; }
            .cover-card { border: 1px solid rgba(255,255,255,.14); border-radius: 16px; padding: 10px; background: rgba(255,255,255,.06); }
            .cover-card span { display: block; color: #94a3b8; font-size: 9px; margin-bottom: 3px; font-weight: 700; }
            .cover-card strong { font-size: 12px; font-weight: 800; }
            .cover-coords { margin-top: 12px; border: 1px solid rgba(255,255,255,.14); border-radius: 12px; padding: 10px 14px; background: rgba(255,255,255,.06); display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
            .cover-coords span { color: #94a3b8; font-size: 10px; font-weight: 700; }
            .cover-coords strong { color: #fff; font-size: 12px; font-weight: 700; font-family: monospace; }
            .cover-meta { margin-top: 12px; display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; }
            .report-code { font-family: monospace; font-size: 12px; color: #94a3b8; font-weight: 700; letter-spacing: 1px; }
            .cover-footer { position: absolute; bottom: 0; left: 0; right: 0; z-index: 3; display: flex; justify-content: space-between; align-items: center; padding: 0 44px 28px; font-size: 10px; color: #94a3b8; font-weight: 700; }
          </style>
        </head>
        <body style="${params.coverImage ? `--page-bg: url('${params.coverImage}')` : ""}">
          ${
            params.startImage
              ? `
          <section class="page artwork-page">
            <img class="artwork-img" src="${params.startImage}" alt="Intro artwork" />
            <div class="artwork-overlay">
              <div class="artwork-welcome">
                <div class="artwork-brand">${params.logoWhiteImage ? `<img src="${params.logoWhiteImage}" style="height: 44px; object-fit: contain; filter: brightness(0) invert(1);" />` : "DigitalBrokerage"}</div>
                <div class="artwork-title">تقرير مسح المنطقة</div>
                <div class="artwork-location">${escapedLocationName}</div>
                <div class="artwork-stats">
                  <div class="artwork-stat"><span>عدد المواقع</span><strong>${total}</strong></div>
                  <div class="artwork-stat"><span>عدد التصنيفات</span><strong>${Object.keys(typeCounts).length}</strong></div>
                  <div class="artwork-stat"><span>نطاق البحث</span><strong>${params.radius.toLocaleString()} م</strong></div>
                </div>
                <div class="artwork-coords">${params.latitude.toFixed(6)}, ${params.longitude.toFixed(6)}</div>
                <div class="artwork-date">${this.formatReportDate(params.generatedAt)}</div>
              </div>
            </div>
          </section>
          `
              : ""
          }

          <section class="page major">
            ${pageHeader("إخلاء المسؤولية وفهرس التقرير")}
            <h3 class="section-title">إخلاء مسؤولية</h3>
            <div class="notice keep">
              <ul style="margin: 0; padding-right: 16px; list-style-type: square; font-size: 10px; line-height: 1.65;">
                <li style="margin-bottom: 8px;">تم تقديم المعلومات والبيانات في هذا التقرير بهدف تقديم المعلومات العامة فقط، على الرغم من أننا نسعى للحفاظ على دقة وموثوقية البيانات المقدمة، إلا أننا لا نقدم أي تصريحات أو ضمانات صريحة أو ضمنية بشأن اكتمال أو ملاءمة أو دقة هذه المعلومات.</li>
                <li style="margin-bottom: 8px;">لا تتحمل المنصة أي مسؤولية أو التزام بأي خطأ أو نقص في محتوى التقرير، كما يُنصح المستخدمون بالتحقق بشكل مستقل من المعلومات المقدمة، وإذا لزم الأمر البحث عن استشارة مهنية قبل اتخاذ أي قرارات استناداً على البيانات المقدمة.</li>
                <li style="margin-bottom: 8px;">قد يحتوي هذا التقرير على توقعات، تقديرات، أو بيانات توجيهية أخرى قابلة للتغيير بناءً على عوامل متنوعة، ولا تتحمل المنصة أي التزام بتحديث أو إعلام المستخدمين بأي تغييرات من هذا القبيل.</li>
                <li style="margin-bottom: 8px;">تخلي المنصة نفسها من جميع المسؤوليات عن أي خسارة أو ضرر أو إزعاج ناتج عن استخدام أو الاعتماد على المعلومات المقدمة في هذا التقرير، ويقر المستخدمون ويوافقون على الالتزام بالشروط والأحكام المبينة هنا وفي سياسة حدود الاستخدام لمنصة الوساطة الرقمية.</li>
                <li>لا تشكل محتويات هذا التقرير نصائح مالية أو مهنية، كما يُنصح المستخدمون باستشارة الخبراء العقاريين المؤهلين للحصول على نصائح شخصية مصممة وفقاً لظروفهم الفردية.</li>
              </ul>
              <p style="margin: 10px 0 0; font-weight: bold; line-height: 1.4; color: #0f172a; font-size: 10px;">من خلال الوصول إلى هذا التقرير واستخدامه، يقر المستخدمون ويوافقون على الالتزام بالشروط والأحكام المبينة هنا وفي سياسة حدود الاستخدام لمنصة الوساطة الرقمية.</p>
            </div>

            <hr class="divider" />

            <h3 class="section-title">فهرس التقرير</h3>
            <table class="agenda keep">
              <tbody>
                <tr><td>01</td><td>غلاف التقرير والبيانات الأساسية</td></tr>
                <tr><td>02</td><td>إخلاء المسؤولية وفهرس التقرير</td></tr>
                <tr><td>03</td><td>تفاصيل الموقع ومنهجية المسح</td></tr>
                <tr><td>04</td><td>مؤشرات الخدمات وتوزيع التصنيفات</td></tr>
                <tr><td>05</td><td>الصورة التحليلية والمخطط المكاني</td></tr>
                <tr><td>06</td><td>النموذج ثلاثي الأبعاد ولوحة أرقام البحث</td></tr>
                <tr><td>07</td><td>تحليل المسافات والوصول</td></tr>
                <tr><td>08</td><td>لوحة قرار الاستثمار</td></tr>
                <tr><td>09</td><td>فجوات الخدمات والفرص</td></tr>
                <tr><td>10</td><td>مصفوفة المخاطر وملاءمة الاستخدام</td></tr>
                <tr><td>11</td><td>التوصية النهائية</td></tr>
                <tr><td>12</td><td>ملحق البيانات</td></tr>
              </tbody>
            </table>
            ${pageFooter("إخلاء المسؤولية وفهرس التقرير", "02")}
          </section>

          <section class="page major">
            ${pageHeader("تفاصيل الموقع ومنهجية المسح")}
            <div class="stats">
              <div class="stat"><span>عدد المواقع</span><strong>${total}</strong></div>
              <div class="stat"><span>عدد التصنيفات</span><strong>${Object.keys(typeCounts).length}</strong></div>
              <div class="stat"><span>متوسط المسافة</span><strong>${avgDistance}م</strong></div>
              <div class="stat"><span>كثافة المواقع/كم²</span><strong>${density}</strong></div>
            </div>
            <div class="two-col keep" style="margin-bottom:16px">
              <div class="panel">
                <h3 class="section-title">إحداثيات المركز</h3>
                <div class="large-number" style="font-size:20px">${params.latitude.toFixed(6)}</div>
                <div class="large-number" style="font-size:20px">${params.longitude.toFixed(6)}</div>
                <p class="muted">تم حساب المسافات من نقطة المركز المختارة في الخريطة.</p>
              </div>
              <div class="panel">
                <h3 class="section-title">نطاق البحث</h3>
                <div class="large-number">${params.radius.toLocaleString()}م</div>
                <p class="muted">المساحة التقريبية المغطاة: ${(Math.PI * Math.pow(params.radius / 1000, 2)).toFixed(2)} كم²</p>
              </div>
            </div>

            <h3 class="section-title">منهجية المسح</h3>
            <div class="notice keep">
              يقوم النظام بجلب جميع المواقع الواقعة داخل نصف قطر البحث، ثم يحسب المسافة الجغرافية بين كل موقع ونقطة المركز باستخدام معادلة Haversine.
              بعد ذلك يتم ترتيب النتائج حسب القرب، واستخراج التوزيع حسب التصنيف، وحساب كثافة الخدمات، ومؤشرات التنوع وسهولة الوصول.
            </div>
            <div class="two-col keep" style="margin-top:14px">
              <div class="panel dark">
                <h3 class="section-title">مصادر القياس</h3>
                <ul class="small-list">
                  <li>الإحداثيات المختارة من المستخدم</li>
                  <li>نطاق البحث بالمتر</li>
                  <li>قاعدة بيانات الأماكن المحيطة</li>
                  <li>حسابات مسافة مباشرة</li>
                </ul>
              </div>
              <div class="panel">
                <h3 class="section-title">حدود التحليل</h3>
                <p class="muted">التقرير يقيس القرب المكاني وليس جودة الخدمة أو الازدحام أو ساعات العمل. لذلك يعتبر أداة بحث أولية قوية وليست بديلاً عن التحقق الميداني.</p>
              </div>
            </div>
            ${pageFooter("تفاصيل الموقع ومنهجية المسح", "03")}
          </section>

          <section class="page major">
            ${pageHeader("مؤشرات الخدمات وتوزيع التصنيفات")}
            <div class="stats">
              <div class="stat"><span>درجة الجاذبية</span><strong>${serviceScore}%</strong></div>
              <div class="stat"><span>تنوع الخدمات</span><strong>${diversityScore}%</strong></div>
              <div class="stat"><span>سهولة الوصول</span><strong>${accessibilityScore}%</strong></div>
              <div class="stat"><span>داخل 1000م</span><strong>${within1000}</strong></div>
            </div>
            <div class="diagram keep">
              <svg width="100%" height="160" viewBox="0 0 640 160" xmlns="http://www.w3.org/2000/svg">
                <rect width="640" height="160" fill="#f8fafc"/>
                ${scoreBars}
              </svg>
            </div>
            <h3 class="section-title" style="margin-top:12px">توزيع التصنيفات</h3>
            <div class="diagram keep">
              <svg width="100%" height="220" viewBox="0 0 640 220" xmlns="http://www.w3.org/2000/svg">
                <rect width="640" height="220" fill="#f8fafc"/>
                ${barChart}
              </svg>
            </div>
            <table class="keep">
              <thead><tr><th>#</th><th>التصنيف</th><th>العدد</th><th>النسبة</th></tr></thead>
              <tbody>${topTypeRows}</tbody>
            </table>
            ${pageFooter("مؤشرات الخدمات وتوزيع التصنيفات", "04")}
          </section>

          <section class="page major">
            ${pageHeader("الصورة التحليلية والمخطط المكاني")}
            <div class="diagram keep">${mapVisual}</div>
            <div class="visual-caption keep">
              <div class="explain-card">
                <h4>كيف تقرأ المخطط؟</h4>
                <p>النقطة الحمراء تمثل مركز الموقع. كل نقطة حولها تمثل خدمة أو مرفقاً مرصوداً داخل نطاق البحث. قرب النقاط من المركز يعني سهولة وصول أعلى، وكثرة الألوان تعني تنوعاً أكبر في البيئة المحيطة.</p>
              </div>
              <div class="explain-card">
                <h4>دليل سريع</h4>
                <div class="legend-grid">
                  <div class="legend-item"><span class="legend-dot" style="background:#dc2626"></span>مركز الموقع</div>
                  <div class="legend-item"><span class="legend-dot" style="background:#2563eb"></span>خدمات قريبة</div>
                  <div class="legend-item"><span class="legend-dot" style="background:#16a34a"></span>خدمات داعمة</div>
                  <div class="legend-item"><span class="legend-dot" style="background:#f59e0b"></span>فرص/تصنيفات</div>
                </div>
              </div>
            </div>
            <hr class="divider" />
            <h3 class="section-title">مشهد تحليلي ثلاثي الأبعاد</h3>
            <div class="diagram keep">${aerialVisual}</div>
            <p class="muted" style="margin-top:8px">
              ارتفاع الأعمدة يعبر عن قوة حضور الخدمات وقربها من المركز. الأعمدة الأطول تعني مواقع أقرب أو أكثر تأثيراً في قرار الموقع، بينما انخفاض الأعمدة يعني تأثيراً أقل أو بعداً نسبياً.
            </p>
            ${pageFooter("الصورة التحليلية والمخطط المكاني", "05")}
          </section>

          <section class="page major">
            ${pageHeader("النموذج ثلاثي الأبعاد ولوحة أرقام البحث")}
            <div class="diagram keep">
              <svg width="100%" height="380" viewBox="0 0 640 380" xmlns="http://www.w3.org/2000/svg">
                <rect width="640" height="380" fill="#f8fafc"/>
                <text x="320" y="32" font-size="14" fill="#0f172a" text-anchor="middle" font-weight="900">نموذج 3D لكثافة الخدمات حسب التصنيف</text>
                <text x="320" y="54" font-size="9.5" fill="#64748b" text-anchor="middle">ارتفاع كل عمود يمثل قوة حضور التصنيف داخل نطاق المسح</text>
                ${isoBars}
              </svg>
            </div>
            <hr class="divider" />
            <h3 class="section-title">لوحة أرقام البحث</h3>
            <div class="metric-grid keep">
              <div class="metric"><span>أقرب موقع</span><strong>${nearest[0] ? Math.round(nearest[0].distance || 0) : 0}م</strong><p>${this.escapeHtml(nearest[0]?.name || "لا يوجد")}</p></div>
              <div class="metric"><span>أبعد موقع داخل النطاق</span><strong>${farthestDistance}م</strong><p>يعكس مدى انتشار النتائج داخل نصف القطر.</p></div>
              <div class="metric"><span>وسيط المسافة</span><strong>${medianDistance}م</strong><p>نصف المواقع أقرب من هذا الرقم تقريباً.</p></div>
              <div class="metric"><span>نسبة داخل 500م</span><strong>${total ? Math.round((within500 / total) * 100) : 0}%</strong><p>${within500} موقع في نطاق مشي قريب.</p></div>
              <div class="metric"><span>نسبة داخل 1000م</span><strong>${total ? Math.round((within1000 / total) * 100) : 0}%</strong><p>${within1000} موقع ضمن نطاق وصول سريع.</p></div>
              <div class="metric"><span>خارج 2000م</span><strong>${outside2000}</strong><p>مواقع أبعد نسبياً وتؤثر أقل على سهولة الوصول.</p></div>
            </div>
            ${pageFooter("النموذج ثلاثي الأبعاد ولوحة أرقام البحث", "06")}
          </section>

          <section class="page major">
            ${pageHeader("تحليل المسافات والوصول")}
            <div class="diagram keep">
              <svg width="100%" height="250" viewBox="0 0 640 250" xmlns="http://www.w3.org/2000/svg">
                <rect width="640" height="250" fill="#f8fafc"/>
                ${ringChart}
              </svg>
            </div>
            <h3 class="section-title" style="margin-top:16px">أقرب المواقع</h3>
            <table class="keep">
              <thead><tr><th>#</th><th>الاسم</th><th>النوع</th><th>المسافة</th><th>المدينة</th><th>الإحداثيات</th></tr></thead>
              <tbody>${nearestRows}</tbody>
            </table>
            ${pageFooter("تحليل المسافات والوصول", "07")}
          </section>

          <section class="page major">
            ${pageHeader("لوحة قرار الاستثمار")}
            <div class="decision-hero keep">
              <div class="decision-score"><span>Decision Score</span><strong>${decisionScore}</strong><p>${decisionBand}</p></div>
              <div class="score-note">
                تم بناء الدرجة من قوة الخدمات، تنوع التصنيفات، القرب، قوة عينة البيانات، وتوازن السوق المحيط.
                هذه الدرجة لا تعني شراء أو عدم شراء مباشرة، لكنها تجعل المقارنة بين المواقع أسرع وأكثر انضباطاً.
              </div>
            </div>
            <table class="keep">
              <thead><tr><th>العامل</th><th>الوزن</th><th>القيمة</th><th>قراءة القرار</th></tr></thead>
              <tbody>${decisionRows}</tbody>
            </table>
            <h3 class="section-title" style="margin-top:18px">تحليل الخدمات الأساسية</h3>
            <table class="keep">
              <thead><tr><th>#</th><th>المجموعة</th><th>العدد</th><th>الأقرب</th><th>الدرجة</th><th>أثرها على القرار</th></tr></thead>
              <tbody>${serviceGroupRows}</tbody>
            </table>
            ${pageFooter("لوحة قرار الاستثمار", "08")}
          </section>

          <section class="page major">
            ${pageHeader("فجوات الخدمات والفرص")}
            <div class="notice keep">
              الفجوة لا تعني دائماً ضعف الموقع. أحياناً تعني وجود فرصة تشغيلية إذا كان الطلب مثبتاً ولا توجد منافسة قوية.
              لذلك يجب قراءة هذه الصفحة مع الزيارة الميدانية وسعر الأرض أو العقار ونمو المنطقة.
            </div>
            <table class="keep">
              <thead><tr><th>المجموعة الناقصة</th><th>العدد المرصود</th><th>درجة التغطية</th><th>قراءة الفرصة</th></tr></thead>
              <tbody>${gapRows}</tbody>
            </table>
            <div class="two-col keep" style="margin-top:16px">
              <div class="panel">
                <h3 class="section-title">أفضل استخدامات حسب البيانات</h3>
                <table>
                  <thead><tr><th>الاستخدام</th><th>الدرجة</th><th>الحكم</th><th>السبب</th></tr></thead>
                  <tbody>${fitRows}</tbody>
                </table>
              </div>
              <div class="panel">
                <h3 class="section-title">أسئلة القرار قبل الاعتماد</h3>
                <ul class="small-list">
                  <li>هل السعر يعكس قوة الموقع أو يبالغ فيها؟</li>
                  <li>هل الخدمات الأقرب تعمل فعلياً وبجودة مقبولة؟</li>
                  <li>هل توجد مشاريع مستقبلية تغير الطلب؟</li>
                  <li>هل الوصول الفعلي أسهل من المسافة المباشرة؟</li>
                </ul>
              </div>
            </div>
            ${pageFooter("فجوات الخدمات والفرص", "09")}
          </section>

          <section class="page major">
            ${pageHeader("مصفوفة المخاطر وملاءمة الاستخدام")}
            <table class="keep">
              <thead><tr><th>الخطر</th><th>الإشارة من البيانات</th><th>المستوى</th><th>إجراء التخفيف</th></tr></thead>
              <tbody>${riskRows}</tbody>
            </table>
            <div class="two-col keep" style="margin-top:16px">
              <div class="panel dark">
                <h3 class="section-title">قراءة القرار المختصرة</h3>
                <p style="line-height:1.9;color:#e2e8f0">
                  الدرجة الحالية: <strong style="color:#fff;font-size:18px">${decisionScore}%</strong><br/>
                  الحكم: ${decisionBand}<br/>
                  أكبر تصنيف: ${this.escapeHtml(topTypes[0]?.[0] || "غير محدد")} (${concentrationShare}%).
                </p>
              </div>
              <div class="panel">
                <h3 class="section-title">ما الذي يجعل القرار أقوى؟</h3>
                <ul class="small-list">
                  <li>مقارنة موقعين أو ثلاثة بنفس التقرير.</li>
                  <li>رفع النطاق عند انخفاض عدد النتائج.</li>
                  <li>إضافة صور ميدانية وملاحظات المرور.</li>
                  <li>مراجعة السعر والعائد المتوقع خارج هذا التقرير.</li>
                </ul>
              </div>
            </div>
            ${pageFooter("مصفوفة المخاطر وملاءمة الاستخدام", "10")}
          </section>

          <section class="page major">
            ${pageHeader("التوصية النهائية")}
            <div class="rec keep">${this.escapeHtml(recommendation)}</div>
            <div class="two-col keep" style="margin-top:18px">
              <div class="panel">
                <h3 class="section-title">نقاط القوة</h3>
                <ul class="small-list">
                  <li>عدد مواقع مرصود: ${total}</li>
                  <li>تصنيفات مختلفة: ${Object.keys(typeCounts).length}</li>
                  <li>مواقع ضمن 500م: ${within500}</li>
                  <li>مواقع ضمن 1000م: ${within1000}</li>
                </ul>
              </div>
              <div class="panel">
                <h3 class="section-title">ما يجب التحقق منه</h3>
                <ul class="small-list">
                  <li>جودة الخدمات الأقرب وساعات عملها</li>
                  <li>سهولة الوصول الفعلية بالسيارة والمشي</li>
                  <li>حركة المرور ومداخل الموقع</li>
                  <li>مطابقة البيانات مع زيارة ميدانية</li>
                </ul>
              </div>
            </div>
            ${pageFooter("التوصية النهائية", "11")}
          </section>

          <section class="page major">
            ${pageHeader("ملحق البيانات")}
            <table>
              <thead><tr><th>#</th><th>الاسم</th><th>النوع</th><th>المسافة بالمتر</th><th>المدينة</th></tr></thead>
              <tbody>${appendixRows}</tbody>
            </table>
            ${pageFooter("ملحق البيانات", "12")}
          </section>

          ${
            params.endImage
              ? `
          <section class="page artwork-page">
            <img class="artwork-img" src="${params.endImage}" alt="Report closing page" />
            <div class="artwork-overlay-end">
              <div class="artwork-end-minimal">
                <div class="artwork-end-title">نهاية التقرير</div>
                <div class="artwork-end-location">${escapedLocationName}</div>
                <div class="artwork-end-meta">${this.formatReportDate(params.generatedAt)} • ${reportCode}</div>
              </div>
            </div>
          </section>
          `
              : ""
          }
        </body>
      </html>`;
  }

  private async renderPdfFromHtml(
    html: string,
    htmlPath: string,
    pdfPath: string,
  ) {
    await writeFile(htmlPath, html, "utf8");
    const tempRootCandidates = [
      process.env.CHROME_TEMP_DIR,
      "/root/snap/chromium/common",
      join(homedir(), "snap", "chromium", "common"),
      tmpdir(),
    ].filter(Boolean) as string[];
    const tempRoot =
      tempRootCandidates.find((dir) => {
        try {
          return existsSync(dir);
        } catch {
          return false;
        }
      }) || tmpdir();
    await mkdir(tempRoot, { recursive: true });
    const tempDir = await mkdtemp(join(tempRoot, "scan-report-"));
    const tempHtmlPath = join(tempDir, "report.html");
    const tempPdfPath = join(tempDir, "report.pdf");
    await writeFile(tempHtmlPath, html, "utf8");
    const htmlUrl = pathToFileURL(tempHtmlPath).href;

    const candidates = [
      process.env.CHROME_PATH,
      "google-chrome",
      "google-chrome-stable",
      "chromium-browser",
      "chromium",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium-browser",
      "/usr/bin/chromium",
      "/snap/bin/chromium",
    ].filter(Boolean) as string[];

    const failures: string[] = [];
    const waitForPdf = async (filePath: string) => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          const fileStat = await stat(filePath);
          if (fileStat.size > 0) return true;
        } catch {
          // Chromium snap can report "bytes written" before the host sees the file.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    };
    const copyRenderedPdf = async () => {
      await copyFile(tempPdfPath, pdfPath);
      const copied = await waitForPdf(pdfPath);
      if (!copied) {
        throw new Error(
          `PDF was created in temp but could not be copied to ${pdfPath}`,
        );
      }
    };

    try {
      for (const browser of candidates) {
        await rm(tempPdfPath, { force: true }).catch(() => undefined);
        try {
          const result = await execFileAsync(browser, [
            "--headless",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--allow-file-access-from-files",
            "--no-pdf-header-footer",
            `--user-data-dir=${join(tempDir, "chrome-profile")}`,
            `--print-to-pdf=${tempPdfPath}`,
            htmlUrl,
          ]);
          if (!(await waitForPdf(tempPdfPath))) {
            const stdout = String((result as any)?.stdout || "").trim();
            const stderr = String((result as any)?.stderr || "").trim();
            throw new Error(
              `Chrome command completed but PDF was not created at ${tempPdfPath}${stdout ? ` stdout=${stdout}` : ""}${stderr ? ` stderr=${stderr}` : ""}`,
            );
          }
          await copyRenderedPdf();
          return;
        } catch (error: any) {
          if (await waitForPdf(tempPdfPath)) {
            await copyRenderedPdf();
            return;
          }
          failures.push(
            `${browser}: ${error?.code || "ERROR"} ${error?.message || ""}`.trim(),
          );
        }
      }

      throw new Error(
        `Unable to render scan report PDF. Attempts: ${failures.join(" | ")}`,
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  private async listUserScanReportFiles(
    userId: string,
  ): Promise<ScanReportFile[]> {
    const dir = this.getUserScanReportsDir(userId);
    if (!existsSync(dir)) return [];

    const entries = await readdir(dir);
    const files = await Promise.all(
      entries
        .filter((name) => name.endsWith(".pdf") || name.endsWith(".xls"))
        .map(async (name): Promise<ScanReportFile> => {
          const filePath = join(dir, name);
          const fileStat = await stat(filePath);
          const isPdf = name.endsWith(".pdf");
          const locationName = this.prettifyScanReportLocationFromFile(name);
          return {
            id: `scan-report-${name}`,
            type: isPdf ? "scan_report_pdf" : "scan_report_excel",
            name: `DigitalBrokerage - ${locationName} - ${isPdf ? "PDF" : "Excel"}`,
            locationName,
            url: this.getPublicUploadUrl("scan-reports", userId, name),
            date: fileStat.mtime,
            description: `تقرير مسح خريطة مولد بالذكاء الاصطناعي لـ ${locationName}`,
          };
        }),
    );

    return files;
  }

  async generateScanReportFiles(
    userId: string,
    dto: {
      latitude: number;
      longitude: number;
      radius: number;
      mapImage?: string;
      locationName?: string;
    },
  ) {
    const latitude = Number(dto.latitude);
    const longitude = Number(dto.longitude);
    const radius = Math.max(100, Math.min(Number(dto.radius) || 1000, 10000));
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error("Invalid coordinates");
    }

    const rawPlaces = await this.placesService.getPlaces(
      latitude,
      longitude,
      radius,
    );
    const places: ScanReportPlace[] = rawPlaces
      .map((place: any) => ({
        id: place.id,
        name: place.name,
        type: place.type,
        city: place.city,
        latitude: Number(place.latitude),
        longitude: Number(place.longitude),
        distance: this.calculateDistance(
          latitude,
          longitude,
          Number(place.latitude),
          Number(place.longitude),
        ),
      }))
      .sort((a, b) => (a.distance || 0) - (b.distance || 0));

    const generatedAt = new Date();
    const inferredLocationName =
      dto.locationName ||
      places[0]?.city ||
      places[0]?.name ||
      `موقع-${latitude.toFixed(4)}-${longitude.toFixed(4)}`;
    const fileLocationName = this.sanitizeFilePart(inferredLocationName);
    const reportId = `${fileLocationName}-${generatedAt.toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const dir = this.getUserScanReportsDir(userId);
    await mkdir(dir, { recursive: true });

    const excelName = `map-scan-${reportId}.xls`;
    const htmlName = `map-scan-${reportId}.html`;
    const pdfName = `map-scan-${reportId}.pdf`;
    const excelPath = join(dir, excelName);
    const htmlPath = join(dir, htmlName);
    const pdfPath = join(dir, pdfName);

    const mapImage =
      typeof dto.mapImage === "string" &&
      dto.mapImage.startsWith("data:image/") &&
      dto.mapImage.length < 8_000_000
        ? dto.mapImage
        : undefined;
    const coverSetting = await this.settingsService.findOne(
      "theme_reportCoverUrl",
    );
    const logoBlackSetting =
      await this.settingsService.findOne("theme_logoBlackUrl");
    const logoWhiteSetting =
      await this.settingsService.findOne("theme_logoWhiteUrl");

    const localCoverImage = await this.resolveSeederReportImage("cover.jpeg");
    const startImage = await this.resolveSeederReportImage("start.jpeg");
    const endImage = await this.resolveSeederReportImage("end.jpeg");

    const coverImage =
      (coverSetting?.value
        ? await this.resolveReportImageSource(coverSetting.value)
        : undefined) || localCoverImage;
    const logoBlackImage = logoBlackSetting?.value
      ? await this.resolveReportImageSource(logoBlackSetting.value)
      : undefined;
    const logoWhiteImage = logoWhiteSetting?.value
      ? await this.resolveReportImageSource(logoWhiteSetting.value)
      : undefined;

    const payload = {
      latitude,
      longitude,
      radius,
      places,
      generatedAt,
      mapImage,
      coverImage,
      startImage,
      endImage,
      logoBlackImage,
      logoWhiteImage,
      locationName: inferredLocationName,
    };
    await writeFile(
      excelPath,
      `\ufeff${this.buildExcelReportHtml(payload)}`,
      "utf8",
    );
    await this.renderPdfFromHtml(
      this.buildPdfReportHtml(payload),
      htmlPath,
      pdfPath,
    );

    return {
      count: places.length,
      files: [
        {
          id: `scan-report-${pdfName}`,
          type: "scan_report_pdf",
          name: `DigitalBrokerage - ${inferredLocationName} - PDF`,
          locationName: inferredLocationName,
          url: this.getPublicUploadUrl("scan-reports", userId, pdfName),
          date: generatedAt,
        },
        {
          id: `scan-report-${excelName}`,
          type: "scan_report_excel",
          name: `DigitalBrokerage - ${inferredLocationName} - Excel`,
          locationName: inferredLocationName,
          url: this.getPublicUploadUrl("scan-reports", userId, excelName),
          date: generatedAt,
        },
      ],
    };
  }

  async createTransaction(
    createDto: CreateTransactionDto,
    user?: any,
  ): Promise<FinancialTransaction> {
    if (user && !this.isAdmin(user)) {
      const scopedIds = await this.getScopedUserIds(user);
      if (
        [createDto.fromUserId, createDto.toUserId].some(
          (id) => id && !scopedIds.includes(id),
        )
      ) {
        throw new ForbiddenException(
          "You do not have permission to create this transaction",
        );
      }
    }
    if ("workspaceUserId" in createDto || "id" in createDto || "fromUser" in createDto || "toUser" in createDto)
      throw new BadRequestException();
    const transaction = this.transactionRepository.create(createDto);
    if (user && !this.isAdmin(user) && !transaction.fromUserId && !transaction.toUserId) {
      transaction.workspaceUserId = user.userId || user.id;
      if (!transaction.workspaceUserId) throw new ForbiddenException();
    }
    return this.transactionRepository.save(transaction);
  }

  async updateTransaction(
    id: string,
    dto: Partial<CreateTransactionDto>,
    user?: any,
  ): Promise<FinancialTransaction> {
    const transaction = await this.transactionRepository.findOne({
      where: { id },
    });
    if (!transaction) throw new Error("Transaction not found");
    if (user && !this.isAdmin(user)) {
      const scopedIds = await this.getScopedUserIds(user);
      if (transaction.workspaceUserId
        ? !scopedIds.includes(transaction.workspaceUserId)
        : !transaction.fromUserId && !transaction.toUserId) throw new ForbiddenException();
      if (
        [
          transaction.fromUserId,
          transaction.toUserId,
          dto.fromUserId,
          dto.toUserId,
        ].some((id) => id && !scopedIds.includes(id))
      ) {
        throw new ForbiddenException(
          "You do not have permission to update this transaction",
        );
      }
    }
    if ("workspaceUserId" in dto || "id" in dto || "fromUser" in dto || "toUser" in dto) throw new BadRequestException();
    Object.assign(transaction, dto);
    return this.transactionRepository.save(transaction);
  }

  async deleteTransaction(id: string, user?: any): Promise<void> {
    const transaction = await this.transactionRepository.findOne({
      where: { id },
    });
    if (!transaction) throw new Error("Transaction not found");
    if (user && !this.isAdmin(user)) {
      const scopedIds = await this.getScopedUserIds(user);
      if (transaction.workspaceUserId
        ? !scopedIds.includes(transaction.workspaceUserId)
        : !transaction.fromUserId && !transaction.toUserId) throw new ForbiddenException();
      if (
        [transaction.fromUserId, transaction.toUserId].some(
          (id) => id && !scopedIds.includes(id),
        )
      ) {
        throw new ForbiddenException(
          "You do not have permission to delete this transaction",
        );
      }
    }
    await this.transactionRepository.remove(transaction);
  }

  async createExpense(
    createDto: CreateTransactionDto,
    user?: any,
  ): Promise<FinancialTransaction> {
    createDto.type = TransactionType.EXPENSE;
    createDto.status = TransactionStatus.COMPLETED; // Expenses are usually recorded as completed
    return this.createTransaction(createDto, user);
  }

  async requestWithdrawal(
    userId: string,
    amount: number,
  ): Promise<FinancialTransaction> {
    if (!userId) throw new UnauthorizedException("Authentication required");
    if (
      typeof amount !== "number" ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001
    ) {
      throw new BadRequestException("Invalid withdrawal amount");
    }
    return this.transactionRepository.manager.transaction(async (manager) => {
      const owner = await manager.findOne(User, {
        select: PROVIDER_USER_SELECT,
        where: { id: userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!owner) throw new BadRequestException("Wallet owner not found");
      const entries = await manager.find(FinancialTransaction, {
        where: [{ fromUserId: userId }, { toUserId: userId }],
      });
      if (walletBalance(entries, userId) < amount)
        throw new BadRequestException("Insufficient balance");
      return manager.save(FinancialTransaction, {
        type: TransactionType.WITHDRAWAL,
        amount,
        fromUserId: userId,
        status: TransactionStatus.PENDING,
        description: "Withdrawal request",
      });
    });
  }

  async findAll(user: any): Promise<FinancialTransaction[]> {
    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .leftJoinAndSelect("tx.fromUser", "fromUser")
      .leftJoinAndSelect("tx.toUser", "toUser")
      .orderBy("tx.transactionDate", "DESC");
    await this.applyTransactionScope(query, "tx", user);
    return query.getMany();
  }

  private escapeCsvValue(value: unknown) {
    if (value === null || value === undefined) return "";
    const str = String(value);
    const escaped = str.replace(/"/g, '""');
    if (/[",\n\r]/.test(escaped)) return `"${escaped}"`;
    return escaped;
  }

  async exportTransactionsCsv(
    user: any,
    filters?: {
      type?: string;
      status?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
    },
  ): Promise<string> {
    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .leftJoinAndSelect("tx.fromUser", "fromUser")
      .leftJoinAndSelect("tx.toUser", "toUser")
      .orderBy("tx.transactionDate", "DESC");

    await this.applyTransactionScope(query, "tx", user);

    if (filters?.type && filters.type !== "all") {
      query.andWhere("tx.type = :type", { type: filters.type });
    }
    if (filters?.status && filters.status !== "all") {
      query.andWhere("tx.status = :status", { status: filters.status });
    }
    if (filters?.startDate) {
      const start = new Date(filters.startDate);
      if (!isNaN(start.getTime()))
        query.andWhere("tx.transactionDate >= :start", {
          start: start.toISOString(),
        });
    }
    if (filters?.endDate) {
      const end = new Date(filters.endDate);
      if (!isNaN(end.getTime()))
        query.andWhere("tx.transactionDate <= :end", {
          end: end.toISOString(),
        });
    }
    if (filters?.search) {
      const search = `%${filters.search}%`;
      query.andWhere(
        `(
          tx.description ILIKE :search
          OR tx.referenceId ILIKE :search
          OR CAST(tx.id AS text) ILIKE :search
          OR fromUser.firstName ILIKE :search
          OR fromUser.lastName ILIKE :search
          OR toUser.firstName ILIKE :search
          OR toUser.lastName ILIKE :search
        )`,
        { search },
      );
    }

    const rows = await query.getMany();

    const headers = [
      "ID",
      "Reference",
      "Description",
      "Type",
      "Amount",
      "Status",
      "Payment Method",
      "From User",
      "To User",
      "Date",
    ];

    const lines = [
      headers.map((h) => this.escapeCsvValue(h)).join(","),
      ...rows.map((tx) => {
        const fromName = [tx.fromUser?.firstName, tx.fromUser?.lastName]
          .filter(Boolean)
          .join(" ");
        const toName = [tx.toUser?.firstName, tx.toUser?.lastName]
          .filter(Boolean)
          .join(" ");
        return [
          tx.id,
          (tx as any).referenceId || "",
          tx.description || "",
          tx.type || "",
          tx.amount ?? "",
          tx.status || "",
          (tx as any).paymentMethod || "",
          fromName,
          toName,
          tx.transactionDate ? new Date(tx.transactionDate).toISOString() : "",
        ]
          .map((v) => this.escapeCsvValue(v))
          .join(",");
      }),
    ];

    // BOM improves Arabic rendering in Excel
    return `\ufeff${lines.join("\r\n")}`;
  }

  // Get User Transactions (Where user is sender OR receiver)
  async getUserTransactions(userId: string): Promise<FinancialTransaction[]> {
    return this.transactionRepository.find({
      where: [{ fromUserId: userId }, { toUserId: userId }],
      order: { transactionDate: "DESC" },
      relations: ["fromUser", "toUser"],
    });
  }

  // Calculate User Balance (In - Out)
  async getUserBalance(userId: string): Promise<number> {
    return walletBalance(await this.getUserTransactions(userId), userId);
  }

  // Dashboard Stats (Admin view usually, or general stats)
  async getDashboardStats(user: any) {
    const scopedIds = await this.getScopedUserIds(user);

    // Financial Stats
    const totalSales = await this.sumAmountByType(TransactionType.SALE, user);
    const totalRentals = await this.sumAmountByType(TransactionType.RENT, user);
    const totalCommission = await this.sumCommission(user);
    const totalRevenue = totalCommission; // Assuming revenue is commission
    const totalTax = await this.sumTax(user);
    const totalExpenses = await this.sumAmountByType(
      TransactionType.EXPENSE,
      user,
    );
    const netProfit = totalCommission - totalExpenses;

    // User Stats
    const totalUsers = this.isAdmin(user)
      ? await this.userRepository.count()
      : scopedIds.length;

    // Operations Stats (Bookings)
    // Active = Pending, Accepted, Paid (Not Completed or Cancelled)
    const bookingWhere = this.isAdmin(user)
      ? [
          { status: BookingStatus.PENDING },
          { status: BookingStatus.ACCEPTED },
          { status: BookingStatus.PAID },
        ]
      : [
          { userId: In(scopedIds), status: BookingStatus.PENDING } as any,
          { userId: In(scopedIds), status: BookingStatus.ACCEPTED } as any,
          { userId: In(scopedIds), status: BookingStatus.PAID } as any,
        ];

    const activeOperations = await this.bookingRepository.count({
      where: bookingWhere as any,
    });

    const totalBookings = this.isAdmin(user)
      ? await this.bookingRepository.count()
      : await this.bookingRepository.count({
          where: { userId: In(scopedIds) } as any,
        });
    const completedBookings = this.isAdmin(user)
      ? await this.bookingRepository.count({
          where: { status: BookingStatus.COMPLETED },
        })
      : await this.bookingRepository.count({
          where: {
            userId: In(scopedIds),
            status: BookingStatus.COMPLETED,
          } as any,
        });

    // Conversion Rate: Completed / Total (Prevent division by zero)
    const conversionRate =
      totalBookings > 0
        ? Math.round((completedBookings / totalBookings) * 100)
        : 0;

    const invoiceBase = this.invoiceRepository.createQueryBuilder("inv");
    await this.applyInvoiceScope(invoiceBase, "inv", user);
    const invoiceRows = await invoiceBase.getMany();
    const invoiceStats = {
      paidCount: invoiceRows.filter((inv) => inv.status === InvoiceStatus.PAID)
        .length,
      unpaidCount: invoiceRows.filter(
        (inv) => inv.status === InvoiceStatus.UNPAID,
      ).length,
      draftCount: invoiceRows.filter(
        (inv) => inv.status === InvoiceStatus.DRAFT,
      ).length,
      paidTotal: invoiceRows
        .filter((inv) => inv.status === InvoiceStatus.PAID)
        .reduce((sum, inv) => sum + Number(inv.total || 0), 0),
      outstandingTotal: invoiceRows
        .filter((inv) => inv.status === InvoiceStatus.UNPAID)
        .reduce((sum, inv) => sum + Number(inv.total || 0), 0),
    };

    const recentTransactionsQuery = this.transactionRepository
      .createQueryBuilder("tx")
      .orderBy("tx.transactionDate", "DESC")
      .take(8);
    await this.applyTransactionScope(recentTransactionsQuery, "tx", user);
    const recentTransactions = await recentTransactionsQuery.getMany();

    const expenseBreakdownQuery = this.transactionRepository
      .createQueryBuilder("tx")
      .select(`COALESCE(tx.expenseCategory, 'Other')`, "category")
      .addSelect("COALESCE(SUM(tx.amount), 0)", "total")
      .where("tx.type = :type", { type: TransactionType.EXPENSE })
      .andWhere("tx.status = :status", { status: TransactionStatus.COMPLETED })
      .groupBy("tx.expenseCategory")
      .orderBy("total", "DESC")
      .limit(6);
    await this.applyTransactionScope(expenseBreakdownQuery, "tx", user);
    const expenseBreakdown = await expenseBreakdownQuery
      .getRawMany()
      .then((rows) =>
        rows.map((row) => ({
          category: row.category || "Other",
          total: Number(row.total || 0),
        })),
      );

    const monthlyTotals = await this.getMonthlyWorkspaceTotals(user);

    return {
      totalUsers,
      activeOperations,
      totalRevenue,
      conversionRate,
      // Extra details if needed by chart or other views
      totalSales,
      totalRentals,
      totalCommission,
      totalExpenses,
      totalTax,
      netProfit,
      invoiceStats,
      recentTransactions,
      expenseBreakdown,
      monthlyTotals,
    };
  }

  async createInvoice(
    userId: string,
    dto: {
      amount: number;
      referenceType?: string;
      referenceId?: string;
      description?: string;
      documentUrl?: string;
    },
    user?: any,
  ): Promise<Invoice> {
    if (dto.referenceType === EMAIL_MARKETING_INVOICE_REFERENCE_TYPE) {
      throw new BadRequestException(
        "EmailMarketing invoices must be issued through marketing approval",
      );
    }
    if (dto.referenceType === PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE) {
      throw new BadRequestException(
        "ProviderActivation invoices must be issued through provider review",
      );
    }
    const serviceFee = 0;
    const tax = dto.amount * 0.15;
    const total = dto.amount + serviceFee + tax;
    const invoice = this.invoiceRepository.create({
      userId,
      amount: dto.amount,
      serviceFee,
      tax,
      total,
      status: InvoiceStatus.UNPAID,
      referenceType: dto.referenceType,
      referenceId: dto.referenceId,
      description: dto.description,
      documentUrl: dto.documentUrl,
    });
    return this.invoiceRepository.save(invoice);
  }

  async getUserInvoices(userId: string): Promise<Invoice[]> {
    const invoices = await this.invoiceRepository.find({
      where: { userId },
      order: { createdAt: "DESC" },
    });
    const requestIds = [
      ...new Set(
        invoices
          .filter(
            (invoice) =>
              invoice.referenceType === "ServiceRequest" && invoice.referenceId,
          )
          .map((invoice) => invoice.referenceId),
      ),
    ];
    if (!requestIds.length) return invoices;

    const requests = await this.serviceRequestRepository.find({
      where: { id: In(requestIds), userId },
      select: {
        id: true,
        clientName: true,
        phone: true,
        city: true,
        district: true,
        serviceType: true,
        category: true,
        quantity: true,
        price: true,
        status: true,
      },
    });
    const byId = new Map(requests.map((request) => [request.id, request]));
    return invoices.map((invoice) => {
      const request =
        invoice.referenceType === "ServiceRequest"
          ? byId.get(invoice.referenceId)
          : undefined;
      return request ? { ...invoice, serviceRequest: request } : invoice;
    });
  }

  async getAllInvoices(user: any): Promise<Invoice[]> {
    const query = this.invoiceRepository
      .createQueryBuilder("inv")
      .leftJoinAndSelect("inv.user", "user")
      .orderBy("inv.createdAt", "DESC");
    await this.applyInvoiceScope(query, "inv", user);
    return query.getMany();
  }

  async findInvoiceById(id: string, user?: any): Promise<Invoice | null> {
    const invoice = await this.invoiceRepository.findOne({ where: { id } });
    if (!invoice || !user) return invoice;
    if (this.isAdmin(user)) return invoice;
    const scopedIds = await this.getScopedUserIds(user);
    return scopedIds.includes(invoice.userId) ? invoice : null;
  }

  async updateInvoiceStatus(
    id: string,
    status: InvoiceStatus,
    user?: any,
  ): Promise<Invoice> {
    const invoice = await this.invoiceRepository.findOne({ where: { id } });
    if (!invoice) throw new Error("Invoice not found");
    if (user && !this.isAdmin(user)) {
      const scopedIds = await this.getScopedUserIds(user);
      if (!scopedIds.includes(invoice.userId))
        throw new ForbiddenException(
          "You do not have permission to update this invoice",
        );
    }
    if (
      invoice.referenceType === EMAIL_MARKETING_INVOICE_REFERENCE_TYPE &&
      status === InvoiceStatus.PAID
    ) {
      throw new BadRequestException(
        "EmailMarketing invoices can only be paid through wallet or payment gateway",
      );
    }
    if (
      invoice.referenceType === PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE &&
      status === InvoiceStatus.PAID
    ) {
      throw new BadRequestException(
        "ProviderActivation invoices can only be paid through wallet or payment gateway",
      );
    }
    invoice.status = status;
    return this.invoiceRepository.save(invoice);
  }

  async updateInvoice(
    id: string,
    dto: {
      amount?: number;
      description?: string;
      status?: string;
      documentUrl?: string | null;
    },
    user?: any,
  ): Promise<Invoice> {
    const invoice = await this.invoiceRepository.findOne({ where: { id } });
    if (!invoice) throw new Error("Invoice not found");
    if (user && !this.isAdmin(user)) {
      const scopedIds = await this.getScopedUserIds(user);
      if (!scopedIds.includes(invoice.userId))
        throw new ForbiddenException(
          "You do not have permission to update this invoice",
        );
    }

    if (typeof dto.amount === "number" && dto.amount >= 0) {
      if (invoice.referenceType === PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE) {
        throw new BadRequestException(
          "ProviderActivation invoice amount must be updated through provider review",
        );
      }
      invoice.amount = dto.amount;
      invoice.tax = dto.amount * 0.15;
      invoice.total =
        dto.amount + Number(invoice.serviceFee || 0) + Number(invoice.tax || 0);
    }

    if (dto.description !== undefined) {
      invoice.description = dto.description;
    }

    if (
      dto.status !== undefined &&
      Object.values(InvoiceStatus).includes(dto.status as InvoiceStatus)
    ) {
      if (
        invoice.referenceType === EMAIL_MARKETING_INVOICE_REFERENCE_TYPE &&
        dto.status === InvoiceStatus.PAID
      ) {
        throw new BadRequestException(
          "EmailMarketing invoices can only be paid through wallet or payment gateway",
        );
      }
      if (
        invoice.referenceType === PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE &&
        dto.status === (InvoiceStatus.PAID as string)
      ) {
        throw new BadRequestException(
          "ProviderActivation invoices can only be paid through wallet or payment gateway",
        );
      }
      invoice.status = dto.status as InvoiceStatus;
    }

    if (dto.documentUrl !== undefined) {
      invoice.documentUrl = dto.documentUrl || null;
    }

    return this.invoiceRepository.save(invoice);
  }

  async deleteInvoice(id: string, user?: any): Promise<void> {
    const invoice = await this.invoiceRepository.findOne({ where: { id } });
    if (!invoice) throw new Error("Invoice not found");
    if (user && !this.isAdmin(user)) {
      const scopedIds = await this.getScopedUserIds(user);
      if (!scopedIds.includes(invoice.userId))
        throw new ForbiddenException(
          "You do not have permission to delete this invoice",
        );
    }
    if (
      invoice.referenceType === PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE &&
      invoice.status === InvoiceStatus.PAID
    ) {
      throw new BadRequestException(
        "Paid ProviderActivation invoices cannot be deleted",
      );
    }
    await this.invoiceRepository.remove(invoice);
  }

  async payInvoice(
    userId: string,
    invoiceId: string,
    paymentMethod: PaymentMethod,
  ): Promise<Invoice> {
    if (!userId) throw new UnauthorizedException("Authentication required");
    if (paymentMethod !== PaymentMethod.WALLET)
      throw new BadRequestException(
        "Card payments must use the payment gateway",
      );
    const target = await this.invoiceRepository.findOne({
      where: [
        { id: invoiceId, userId },
        { referenceId: invoiceId, userId, referenceType: "ServiceRequest" },
      ],
    });
    if (
      target &&
      ["GeideaWalletTopup", "GeideaSubscription"].includes(target.referenceType)
    ) {
      throw new BadRequestException(
        "This invoice must use the payment gateway",
      );
    }
    return this.invoiceRepository.manager.transaction(async (manager) => {
      const owner = await manager.findOne(User, {
        select: PROVIDER_USER_SELECT,
        where: { id: userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!owner) throw new BadRequestException("Wallet owner not found");
      let invoice = await manager.findOne(Invoice, {
        where: [
          { id: invoiceId, userId },
          { referenceId: invoiceId, userId, referenceType: "ServiceRequest" },
        ],
        lock: { mode: "pessimistic_write" },
      });
      if (!invoice) {
        const request = await manager.findOne(ServiceRequest, {
          where: { id: invoiceId, userId },
          lock: { mode: "pessimistic_write" },
        });
        if (request?.paymentStatus === PaidStatus.UNPAID) {
          invoice = await manager.save(Invoice, {
            userId,
            amount: Number(request.price),
            total: Number(request.price),
            status: InvoiceStatus.UNPAID,
            description: `فاتورة خدمة: ${request.serviceType}`,
            referenceType: "ServiceRequest",
            referenceId: request.id,
          });
        }
      }
      if (!invoice || invoice.status !== InvoiceStatus.UNPAID)
        throw new BadRequestException("Invoice is not payable");
      if (
        ["GeideaWalletTopup", "GeideaSubscription"].includes(
          invoice.referenceType,
        )
      ) {
        throw new BadRequestException(
          "This invoice must use the payment gateway",
        );
      }
      const amount = Number(invoice.total);
      if (!Number.isFinite(amount) || amount <= 0)
        throw new BadRequestException("Invalid invoice amount");
      const request = await invoiceServiceRequest(manager, invoice);
      const adCampaign = await preparePaidAdCampaign(manager, invoice);
      const activationOwner = await prepareProviderActivationInvoice(
        manager,
        invoice,
        true,
        owner,
      );
      const entries = await manager.find(FinancialTransaction, {
        where: [{ fromUserId: userId }, { toUserId: userId }],
      });
      if (walletBalance(entries, userId) < amount)
        throw new BadRequestException("Insufficient balance");
      await manager.save(FinancialTransaction, {
        type: TransactionType.EXPENSE,
        amount,
        fromUserId: userId,
        status: TransactionStatus.COMPLETED,
        paymentMethod: PaymentMethod.WALLET,
        description: `Payment for Invoice #${invoice.id.substring(0, 8)}`,
        referenceType: "invoice",
        referenceId: invoice.id,
      });
      if (request) {
        request.paymentStatus = PaidStatus.PAID;
        if (["construction", "legal"].includes(request.category || "other"))
          request.adminAccepted = true;
        await manager.save(ServiceRequest, request);
      }
      if (adCampaign) {
        await publishPaidAd(manager, invoice, adCampaign);
      }
      if (activationOwner) {
        await fulfillProviderActivationInvoice(manager, invoice, activationOwner);
      }
      invoice.status = InvoiceStatus.PAID;
      return manager.save(Invoice, invoice);
    });
  }

  async getUserCommissions(userId: string): Promise<Commission[]> {
    return this.commissionRepository.find({
      where: { creatorId: userId },
      order: { createdAt: "DESC" },
    });
  }

  async updateCommissionForAdmin(
    id: string,
    dto: {
      status?: string;
      finalCommissionAmount?: number;
      notes?: string;
      attachmentUrl?: string;
    },
    user: any,
  ): Promise<Commission> {
    const commission = await this.commissionRepository.findOne({
      where: { id },
    });
    if (!commission) throw new Error("Commission not found");
    await this.assertUserAccess(user, commission.creatorId);

    const previousStatus = commission.status;

    if (
      dto.status !== undefined &&
      Object.values(CommissionStatus).includes(dto.status as CommissionStatus)
    ) {
      commission.status = dto.status as CommissionStatus;
      if (
        commission.status === CommissionStatus.APPROVED &&
        !commission.approvedAt
      ) {
        commission.approvedAt = new Date();
        commission.reviewedAt = new Date();
        commission.reviewedById = user?.userId || user?.id;
      } else if (commission.status === CommissionStatus.REJECTED) {
        commission.reviewedAt = new Date();
        commission.reviewedById = user?.userId || user?.id;
      } else if (
        commission.status === CommissionStatus.PAID &&
        !commission.paidAt
      ) {
        commission.paidAt = new Date();
      }
    }

    if (
      typeof dto.finalCommissionAmount === "number" &&
      dto.finalCommissionAmount >= 0
    ) {
      commission.finalCommissionAmount = dto.finalCommissionAmount;
    }

    if (dto.notes !== undefined) {
      commission.notes = dto.notes;
    }

    if (dto.attachmentUrl) {
      commission.attachments = [
        ...(commission.attachments || []),
        dto.attachmentUrl,
      ];
    }

    const saved = await this.commissionRepository.save(commission);
    if (
      dto.status &&
      (saved.status === CommissionStatus.APPROVED ||
        saved.status === CommissionStatus.PAID) &&
      previousStatus !== saved.status
    ) {
      await this.createCommissionTransaction(saved);
    }

    return saved;
  }

  async deleteCommissionForAdmin(id: string, user: any): Promise<void> {
    const commission = await this.commissionRepository.findOne({
      where: { id },
    });
    if (!commission) throw new Error("Commission not found");
    await this.assertUserAccess(user, commission.creatorId);
    await this.commissionRepository.remove(commission);
  }

  async removeCommissionAttachment(
    user: any,
    id: string,
    url: string,
  ): Promise<Commission> {
    const commission = await this.commissionRepository.findOne({
      where: { id },
    });
    if (!commission) throw new Error("Commission not found");
    await this.assertUserAccess(user, commission.creatorId);
    commission.attachments = (commission.attachments || []).filter(
      (item) => item !== url,
    );
    return this.commissionRepository.save(commission);
  }

  private async createCommissionTransaction(
    commission: Commission,
  ): Promise<void> {
    const existing = await this.transactionRepository.findOne({
      where: {
        referenceType: "commission",
        referenceId: commission.id,
        toUserId: commission.creatorId,
      },
    });
    if (existing) return;

    await this.createTransaction({
      type: TransactionType.COMMISSION,
      amount: commission.finalCommissionAmount || commission.commissionAmount,
      toUserId: commission.creatorId,
      commissionAmount: commission.commissionAmount,
      taxAmount: commission.taxAmount,
      status: TransactionStatus.COMPLETED,
      referenceType: "commission",
      referenceId: commission.id,
      description: `Commission ${commission.commissionNumber} - ${commission.type}`,
    });
  }

  async getUserFiles(userId: string): Promise<any[]> {
    const invoices = await this.getUserInvoices(userId);

    const commissions = await this.commissionRepository.find({
      where: { creatorId: userId },
      select: [
        "id",
        "attachments",
        "createdAt",
        "commissionNumber",
        "type",
        "totalAmount",
        "commissionAmount",
        "propertyType",
        "city",
      ],
    });

    const files: any[] = [];

    // Map Invoices with documents
    invoices.forEach((inv) => {
      if (inv.documentUrl) {
        files.push({
          id: inv.id,
          type: "invoice",
          name: `Invoice #${inv.id.substring(0, 8)}`,
          url: inv.documentUrl,
          date: inv.createdAt,
          description: inv.description,
          // Pass full object for modal
          raw: inv,
        });
      }
    });

    // Map Commission attachments
    commissions.forEach((comm) => {
      if (comm.attachments && comm.attachments.length > 0) {
        comm.attachments.forEach((url, index) => {
          files.push({
            id: `${comm.id}-${index}`,
            type: "commission_doc",
            name: `Commission #${comm.commissionNumber} - Doc ${index + 1}`,
            url: url,
            date: comm.createdAt,
            description: `Document for Commission ${comm.commissionNumber}`,
            // Pass full object for commission details if needed
            raw: comm,
          });
        });
      }
    });

    const scanReports = await this.listUserScanReportFiles(userId);
    files.push(...scanReports);

    return files.sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
    );
  }

  async getAllFiles(user: any): Promise<any[]> {
    const scopedUserIds = await this.getScopedUserIds(user);
    const users = this.isAdmin(user)
      ? await this.userRepository.find({
          select: ["id", "firstName", "lastName", "email", "phone"] as any,
        })
      : await this.userRepository.find({
          where: scopedUserIds.map((id) => ({ id })) as any,
          select: ["id", "firstName", "lastName", "email", "phone"] as any,
        });

    const allFiles = await Promise.all(
      users.map(async (fileUser) => {
        const files = await this.getUserFiles(fileUser.id);
        return files.map((file) => ({
          ...file,
          user: fileUser,
          userId: fileUser.id,
        }));
      }),
    );

    return allFiles
      .flat()
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  async getCommissions(user: any) {
    // Aggregate commissions by status or time
    // This is a placeholder for more complex aggregation if needed
    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .where("tx.type = :type", { type: TransactionType.COMMISSION })
      .orderBy("tx.transactionDate", "DESC");
    await this.applyTransactionScope(query, "tx", user);
    return query.getMany();
  }

  private async sumAmountByType(
    type: TransactionType,
    user: any,
  ): Promise<number> {
    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .select("SUM(tx.amount)", "sum")
      .where("tx.type = :type", { type })
      .andWhere("tx.status = :status", { status: TransactionStatus.COMPLETED });
    await this.applyTransactionScope(query, "tx", user);
    const { sum } = await query.getRawOne();
    return Number(sum) || 0;
  }

  private async sumCommission(user: any): Promise<number> {
    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .select("SUM(tx.commissionAmount)", "sum")
      .where("tx.status = :status", { status: TransactionStatus.COMPLETED });
    await this.applyTransactionScope(query, "tx", user);
    const { sum } = await query.getRawOne();
    return Number(sum) || 0;
  }

  private async sumTax(user: any): Promise<number> {
    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .select("SUM(tx.taxAmount)", "sum")
      .where("tx.status = :status", { status: TransactionStatus.COMPLETED });
    await this.applyTransactionScope(query, "tx", user);
    const { sum } = await query.getRawOne();
    return Number(sum) || 0;
  }

  private async getMonthlyWorkspaceTotals(user: any) {
    const today = new Date();
    const startD = new Date(today.getFullYear(), today.getMonth() - 5, 1);
    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .where("tx.transactionDate >= :startD", { startD })
      .andWhere("tx.status = :status", { status: TransactionStatus.COMPLETED });
    await this.applyTransactionScope(query, "tx", user);
    const rows = await query.getMany();

    const buckets = Array.from({ length: 6 }).map((_, idx) => {
      const d = new Date(today.getFullYear(), today.getMonth() - (5 - idx), 1);
      return {
        key: `${d.getFullYear()}-${d.getMonth()}`,
        month: d.toLocaleString("en-US", { month: "short" }),
        income: 0,
        expenses: 0,
        net: 0,
      };
    });

    rows.forEach((tx) => {
      const d = new Date(tx.transactionDate);
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      const bucket = buckets.find((item) => item.key === key);
      if (!bucket) return;
      if (
        [
          TransactionType.SALE,
          TransactionType.RENT,
          TransactionType.COMMISSION,
          TransactionType.DEPOSIT,
          TransactionType.SETTLEMENT,
        ].includes(tx.type)
      ) {
        bucket.income += Number(tx.amount || 0);
      } else if (
        tx.type === TransactionType.EXPENSE ||
        tx.type === TransactionType.WITHDRAWAL ||
        tx.type === TransactionType.TAX
      ) {
        bucket.expenses += Number(tx.amount || 0);
      }
      bucket.net = bucket.income - bucket.expenses;
    });

    return buckets.map(({ key, ...rest }) => rest);
  }

  async getChartData(
    user: any,
    status?: string,
    startDate?: string,
    endDate?: string,
  ) {
    const today = new Date();
    let startD: Date;
    let endD: Date = today;

    if (startDate && endDate) {
      startD = new Date(startDate);
      endD = new Date(endDate);
    } else {
      // Fallback to last year if no range provided
      startD = new Date(
        today.getFullYear() - 1,
        today.getMonth(),
        today.getDate(),
      );
    }

    const query = this.transactionRepository
      .createQueryBuilder("tx")
      .where("tx.transactionDate >= :startD", { startD })
      .andWhere("tx.transactionDate <= :endD", { endD });
    await this.applyTransactionScope(query, "tx", user);

    if (status && status !== "ALL") {
      query.andWhere("tx.status = :status", { status });
    } else if (!status) {
      // Default to completed only if no status filter is applied explicitly
      query.andWhere("tx.status = :status", {
        status: TransactionStatus.COMPLETED,
      });
    }

    const transactions = await query.getMany();

    const monthlyData = new Array(12).fill(0);

    transactions.forEach((tx) => {
      const date = new Date(tx.transactionDate);
      const month = date.getMonth();
      monthlyData[month] += Number(tx.amount);
    });

    const result: number[] = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      const monthIndex = d.getMonth();
      result.push(monthlyData[monthIndex]);
    }

    return result;
  }
}
