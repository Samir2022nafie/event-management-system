import {
  Injectable,
  Inject,
  Optional,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as QRCode from 'qrcode';
import { PrismaService } from '@/core/database/prisma.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { SMS_SERVICE, ISmsService } from '@/core/services/sms/sms.interface';
import { EmailAttachment, EmailService } from '@/core/services/email/email.service';
import { UpdateCommunityPayoutDto, GrantEventPassDto, VerifyTelebirrReceiptDto } from './dto';
import {
  extractTelebirrReceiptId,
  buildTelebirrReceiptUrl,
  parseTelebirrReceiptHtml,
  matchesTelebirrPhone,
  isValidTelebirrReceiptCode,
} from './telebirr-receipt.util';
import { ErrorCode } from '@/core/common/enums';

export interface ChapaBankOption {
  name: string;
  slug: string;
  type: 'wallet' | 'bank';
  isActive: boolean;
}

const DEFAULT_ET_BANKS: ChapaBankOption[] = [
  { name: 'Telebirr', slug: 'telebirr', type: 'wallet', isActive: true },
  { name: 'CBEBirr', slug: 'cbebirr', type: 'wallet', isActive: true },
  { name: 'M-Pesa', slug: 'mpesa', type: 'wallet', isActive: true },
  { name: 'Commercial Bank of Ethiopia', slug: 'cbe_bank', type: 'bank', isActive: true },
  { name: 'Awash Bank', slug: 'awash_bank', type: 'bank', isActive: true },
  { name: 'Dashen Bank', slug: 'dashen_bank', type: 'bank', isActive: true },
  { name: 'Hibret Bank', slug: 'hibret_bank', type: 'bank', isActive: true },
  { name: 'Zemen Bank', slug: 'zemen_bank', type: 'bank', isActive: true },
];

interface QrPayload {
  v: 1;
  pid: string;
  eid: string;
  uid: string;
  ref: string;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly notificationsService: NotificationsService,
    @Optional() @Inject(SMS_SERVICE) private readonly smsService?: ISmsService,
    @Optional() private readonly emailService?: EmailService,
  ) {}

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Build a clean single-segment (<= 155 GSM-7 ASCII chars) ticket confirmation SMS
   * without quotes, angle brackets, arrows, or carrier-flagged phrasing so Ethio Telecom /
   * AfroMessage gateways deliver the actual event and reference details unmasked.
   */
  private formatTicketSms(params: {
    attendeeName: string;
    eventTitle: string;
    amountLabel: string;
    startsAt: Date | string;
    refCode: string;
  }): string {
    const cleanText = (val: string) =>
      val
        .replace(/[^\x20-\x7E]/g, ' ')
        .replace(/["'<>()\[\]{}]/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    const name = cleanText(params.attendeeName).slice(0, 20) || 'Member';
    const amount = cleanText(params.amountLabel);
    const ref = cleanText(params.refCode).slice(0, 28);
    const startsStr = new Date(params.startsAt)
      .toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'Africa/Addis_Ababa',
      })
      .replace(/,/g, '');

    const suffix = ` Starts: ${startsStr}, Amount: ${amount}, Ref: ${ref}. Check My Tickets.`;
    const prefix = `Nexus Pass for ${name} - Event: `;
    const maxTitleLen = Math.max(8, 155 - prefix.length - suffix.length);
    const rawTitle = cleanText(params.eventTitle) || 'Nexus Event';
    const title =
      rawTitle.length > maxTitleLen
        ? `${rawTitle.slice(0, Math.max(4, maxTitleLen - 3)).trim()}...`
        : rawTitle;

    return `${prefix}${title}${suffix}`;
  }

  /**
   * Render a scannable PNG QR pass from a signed ticket token for email attachment.
   */
  private async generateQrAttachment(
    qrToken: string,
    eventTitle: string,
  ): Promise<EmailAttachment | null> {
    if (!qrToken) return null;
    try {
      const qrBuffer = await QRCode.toBuffer(qrToken, {
        type: 'png',
        scale: 8,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#151312',
          light: '#ffffff',
        },
      });
      const safeSlug = eventTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
      return {
        filename: safeSlug ? `nexus-qr-${safeSlug}.png` : 'nexus-event-qr.png',
        content: qrBuffer,
        contentType: 'image/png',
      };
    } catch (err: any) {
      this.logger.warn(`Failed to generate QR PNG attachment: ${err?.message || err}`);
      return null;
    }
  }

  /**
   * Send receipt + attached QR entry pass PNG via EmailService for paid or comp tickets.
   */
  private async sendPaymentTicketEmail(params: {
    toEmail?: string | null;
    attendeeName: string;
    eventTitle: string;
    communityName: string;
    organizerName?: string | null;
    venueName?: string | null;
    startsAt: Date | string;
    paidAt?: Date | string | null;
    amountLabel: string;
    methodLabel: string;
    badgeText: string;
    txRef: string;
    providerRef?: string | null;
    qrToken?: string | null;
  }) {
    if (
      !params.toEmail ||
      params.toEmail.toLowerCase().endsWith('@nexus-app.com') ||
      !this.emailService
    ) {
      return;
    }

    const startsAtLabel = new Date(params.startsAt).toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Africa/Addis_Ababa',
    });
    const paidAtLabel = new Date(params.paidAt || Date.now()).toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Africa/Addis_Ababa',
    });

    const qrAttachment = params.qrToken
      ? await this.generateQrAttachment(params.qrToken, params.eventTitle)
      : null;

    const receiptRows: Array<[string, string]> = [
      ['Event', params.eventTitle],
      ['Community', params.communityName],
      ...(params.organizerName ? ([['Organizer', params.organizerName]] as Array<[string, string]>) : []),
      ...(params.venueName ? ([['Venue', params.venueName]] as Array<[string, string]>) : []),
      ['Event Starts', `${startsAtLabel} (EAT)`],
      ['Attendee', params.attendeeName],
      ['Amount Paid', params.amountLabel],
      ['Payment Method', params.methodLabel],
      ['Paid At', `${paidAtLabel} (EAT)`],
      ...(params.providerRef
        ? ([['Payment Reference', params.providerRef]] as Array<[string, string]>)
        : []),
      ['Transaction Ref', params.txRef],
    ];

    const attachmentNote = qrAttachment
      ? `Your scannable gate entry QR code is attached to this email (${qrAttachment.filename}). You can present that attached QR image at the venue entrance or open Nexus -> My Tickets.`
      : 'Open Nexus -> My Tickets to show your QR entry pass at the event gate.';

    const textLines = [
      `Nexus Event Ticket Receipt (${params.methodLabel})`,
      '',
      ...receiptRows.map(([k, v]) => `${k}: ${v}`),
      '',
      attachmentNote,
    ];

    const htmlRows = receiptRows
      .map(
        ([label, value]) =>
          `<tr><td style="padding:8px 0;color:#64748b;font-size:13px;border-bottom:1px solid #e2e8f0;">${this.escapeHtml(label)}</td><td style="padding:8px 0;color:#0f172a;font-size:13px;font-weight:600;text-align:right;border-bottom:1px solid #e2e8f0;">${this.escapeHtml(value)}</td></tr>`,
      )
      .join('');

    const qrBannerHtml = qrAttachment
      ? `<div style="margin:18px 0 0;padding:14px 16px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;color:#78350f;font-size:13px;line-height:1.5;">
           <strong>Gate Entry QR Code Attached:</strong> Download or open the attached <code>${this.escapeHtml(qrAttachment.filename)}</code> file and show it at check-in, or open <strong>Nexus &rarr; My Tickets</strong>.
         </div>`
      : `<p style="color:#475569;font-size:12px;margin:18px 0 0;">Open <strong>Nexus &rarr; My Tickets</strong> to show your QR entry pass at the venue gate.</p>`;

    await this.emailService
      .sendMail({
        to: params.toEmail,
        subject: `Nexus Ticket Receipt — ${params.eventTitle} (${params.amountLabel})`,
        text: textLines.join('\n'),
        html: `
          <div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:14px;">
            <div style="display:inline-block;padding:4px 10px;border-radius:999px;background:#dcfce7;color:#166534;font-size:11px;font-weight:700;letter-spacing:0.6px;">${this.escapeHtml(params.badgeText)}</div>
            <h2 style="color:#0f172a;margin:12px 0 4px;">Nexus Event Ticket Receipt</h2>
            <p style="color:#475569;font-size:13px;margin:0 0 18px;">Your ticket for <strong>${this.escapeHtml(params.eventTitle)}</strong> is confirmed.</p>
            <table style="width:100%;border-collapse:collapse;background:#ffffff;border-radius:10px;padding:12px 16px;">
              <tbody>${htmlRows}</tbody>
            </table>
            ${qrBannerHtml}
          </div>
        `,
        ...(qrAttachment ? { attachments: [qrAttachment] } : {}),
      })
      .catch((err) =>
        this.logger.warn(`Payment receipt email failed for ${params.txRef}: ${err?.message || err}`),
      );
  }

  private getSigningSecret(): string {
    return (
      this.configService.get<string>('encryption.secret') ||
      this.configService.get<string>('ENCRYPTION_SECRET') ||
      process.env.BETTER_AUTH_SECRET ||
      'nexus-default-secret-dev'
    );
  }

  private getChapaConfig() {
    const secretKey = (
      this.configService.get<string>('chapa.secretKey') ||
      process.env.CHAPA_SECRET_KEY ||
      ''
    ).trim();
    const webhookSecret = (
      this.configService.get<string>('chapa.webhookSecret') ||
      process.env.CHAPA_WEBHOOK_SECRET ||
      ''
    ).trim();
    const configuredBaseUrl = (
      this.configService.get<string>('chapa.baseUrl') ||
      process.env.CHAPA_BASE_URL ||
      'https://api.chapa.global'
    )
      .trim()
      .replace(/\/+$/, '');
    const isGlobalKey =
      secretKey.startsWith('CHAPA_TEST_') || secretKey.startsWith('CHAPA_LIVE_');
    const isTestMode =
      secretKey.startsWith('CHAPA_TEST_') ||
      secretKey.startsWith('CHASECK_TEST') ||
      secretKey.includes('_TEST_');
    const isV2 = isGlobalKey || configuredBaseUrl.includes('chapa.global');
    const baseUrl =
      isGlobalKey && configuredBaseUrl === 'https://api.chapa.co'
        ? 'https://api.chapa.global'
        : configuredBaseUrl;

    const returnUrl =
      this.configService.get<string>('chapa.returnUrl') ||
      process.env.CHAPA_RETURN_URL;
    const callbackUrl =
      this.configService.get<string>('chapa.callbackUrl') ||
      process.env.CHAPA_CALLBACK_URL;

    return {
      secretKey,
      webhookSecret,
      baseUrl,
      isV2,
      isTestMode,
      returnUrl,
      callbackUrl,
    };
  }

  private assertChapaConfigured() {
    const cfg = this.getChapaConfig();
    const { secretKey } = cfg;
    if (
      !secretKey ||
      secretKey.includes('your-chapa-test-key') ||
      secretKey.includes('REPLACE_ME')
    ) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Chapa secret key is not configured. Add CHAPA_SECRET_KEY from Settings -> API Keys to nexus-v2-backend/.env.',
      });
    }
    if (secretKey.includes('_PUB_') || secretKey.startsWith('CHAPUBK_')) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'You entered a Chapa Public Key in CHAPA_SECRET_KEY. Replace it with your Chapa Secret/Private Key (without _PUB_ / CHAPUBK_) from Settings -> API Keys.',
      });
    }
    return cfg;
  }

  /**
   * Generate a compact HMAC-SHA256 signed QR token binding payment + event + user + tx_ref.
   */
  generateQrToken(payload: QrPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(encoded)
      .digest('base64url')
      .slice(0, 32);
    return `NEXUS1.${encoded}.${sig}`;
  }

  /**
   * Verify and decode a signed NEXUS1 QR token using constant-time comparison.
   */
  verifyQrToken(token: string): QrPayload | null {
    const parts = token.trim().split('.');
    if (parts.length !== 3 || parts[0] !== 'NEXUS1') {
      return null;
    }

    const [, encoded, providedSig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(encoded)
      .digest('base64url')
      .slice(0, 32);

    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (
        parsed?.v === 1 &&
        typeof parsed.pid === 'string' &&
        typeof parsed.eid === 'string' &&
        typeof parsed.uid === 'string' &&
        typeof parsed.ref === 'string'
      ) {
        return parsed as QrPayload;
      }
      return null;
    } catch {
      return null;
    }
  }

  private normalizeEthiopianPhone(rawPhone?: string | null): string | undefined {
    if (!rawPhone) return undefined;
    const digits = rawPhone.replace(/\s+/g, '');
    if (/^0[79]\d{8}$/.test(digits)) {
      return digits;
    }
    if (/^\+?251[79]\d{8}$/.test(digits)) {
      return `0${digits.replace(/^\+?251/, '')}`;
    }
    return undefined;
  }

  private sanitizeChapaText(text: string, maxLength: number): string {
    const cleaned = text.replace(/[^a-zA-Z0-9 ._-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) return 'Nexus Event';
    return cleaned.slice(0, maxLength).trim();
  }

  private formatPayment(payment: any, isParticipant?: boolean) {
    return {
      id: payment.id,
      eventId: payment.event_id,
      userId: payment.user_id,
      txRef: payment.tx_ref,
      provider: payment.provider,
      providerRef: payment.provider_ref ?? null,
      checkoutUrl: payment.checkout_url ?? null,
      amount: Number(payment.amount),
      currency: payment.currency,
      status: payment.status,
      qrToken: payment.qr_token ?? null,
      paidAt: payment.paid_at ?? null,
      checkedInAt: payment.checked_in_at ?? null,
      checkedInBy: payment.checked_in_by ?? null,
      recipientUserId: payment.recipient_user_id ?? null,
      chapaSubaccountRef: payment.chapa_subaccount_ref ?? null,
      ownerShareAmount:
        payment.owner_share_amount !== null && payment.owner_share_amount !== undefined
          ? Number(payment.owner_share_amount)
          : Number(payment.amount),
      platformFeeAmount:
        payment.platform_fee_amount !== null && payment.platform_fee_amount !== undefined
          ? Number(payment.platform_fee_amount)
          : 0,
      createdAt: payment.created_at,
      ...(typeof isParticipant === 'boolean' ? { isActiveParticipant: isParticipant } : {}),
    };
  }

  /**
   * Fetch supported payout banks and mobile wallets from Chapa (e.g. Telebirr, CBE, CBEBirr).
   */
  async getPayoutBanks(currency = 'ETB'): Promise<ChapaBankOption[]> {
    const { secretKey, baseUrl, isV2 } = this.getChapaConfig();
    if (!secretKey || secretKey.includes('_PUB_') || secretKey.startsWith('CHAPUBK_')) {
      return DEFAULT_ET_BANKS;
    }

    const endpoint = isV2
      ? `${baseUrl}/v2/payouts/banks?currency=${encodeURIComponent(currency.toUpperCase())}`
      : `${baseUrl}/v1/banks`;

    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        headers: { Authorization: `Bearer ${secretKey}` },
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.status !== 'success' || !Array.isArray(data?.data)) {
        return DEFAULT_ET_BANKS;
      }

      const mapped: ChapaBankOption[] = data.data
        .filter((b: any) => b && b.is_active !== false)
        .map((b: any) => {
          const slug = String(b.bank_slug || b.slug || b.id || '').trim();
          const name = String(b.bank_name || b.name || slug).trim();
          const lower = slug.toLowerCase();
          const type: 'wallet' | 'bank' =
            b.type === 'wallet' ||
            b.type === 'mobile_money' ||
            lower === 'telebirr' ||
            lower === 'cbebirr' ||
            lower === 'mpesa' ||
            lower === 'awashbirr'
              ? 'wallet'
              : 'bank';
          return {
            name: slug === 'telebirr' ? 'Telebirr' : name,
            slug,
            type,
            isActive: true,
          };
        })
        .filter((b: ChapaBankOption) => b.slug.length > 0);

      return mapped.length > 0 ? mapped : DEFAULT_ET_BANKS;
    } catch {
      return DEFAULT_ET_BANKS;
    }
  }

  private async createChapaSubaccount(params: {
    communityName: string;
    accountName: string;
    bankSlug: string;
    accountNumber: string;
    ownerSplitPercent: number;
  }): Promise<string> {
    const { secretKey, baseUrl, isV2 } = this.assertChapaConfigured();
    const isWallet = ['telebirr', 'cbebirr', 'mpesa', 'awashbirr'].includes(
      params.bankSlug.toLowerCase(),
    );
    const cleanAccountNumber = isWallet
      ? this.normalizeEthiopianPhone(params.accountNumber) || params.accountNumber.trim()
      : params.accountNumber.trim();

    if (isV2) {
      const response = await fetch(`${baseUrl}/v2/subaccounts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          subaccount_name: this.sanitizeChapaText(`${params.communityName} Payout`, 60),
          account: {
            account_number: cleanAccountNumber,
            account_name: this.sanitizeChapaText(params.accountName, 60),
            bank_slug: params.bankSlug,
          },
          currency: 'ETB',
          split_type: 'percentage',
          split_value: Math.max(1, Math.min(100, Math.round(params.ownerSplitPercent))),
        }),
      });

      const data = await response.json().catch(() => null);
      const ref: string | undefined = data?.data?.subaccount_reference || data?.data?.id;
      if (!response.ok || data?.status !== 'success' || !ref) {
        const msg =
          (typeof data?.message === 'string' && data.message) ||
          JSON.stringify(data || `HTTP ${response.status}`);
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Chapa subaccount creation failed: ${msg}`,
        });
      }
      return ref;
    }

    const v1Resp = await fetch(`${baseUrl}/v1/subaccount`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        business_name: this.sanitizeChapaText(params.communityName, 60),
        account_name: this.sanitizeChapaText(params.accountName, 60),
        bank_code: params.bankSlug,
        account_number: cleanAccountNumber,
        split_type: 'percentage',
        split_value: Number((Math.max(1, Math.min(100, params.ownerSplitPercent)) / 100).toFixed(2)),
      }),
    });
    const v1Data = await v1Resp.json().catch(() => null);
    const v1Ref: string | undefined = v1Data?.data?.subaccount_id || v1Data?.data?.id;
    if (!v1Resp.ok || v1Data?.status !== 'success' || !v1Ref) {
      const msg =
        (typeof v1Data?.message === 'string' && v1Data.message) ||
        JSON.stringify(v1Data || `HTTP ${v1Resp.status}`);
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `Chapa subaccount creation failed: ${msg}`,
      });
    }
    return String(v1Ref);
  }

  private async ensureCommunityChapaSubaccount(community: any): Promise<string | null> {
    if (community?.chapa_subaccount_ref) {
      return community.chapa_subaccount_ref;
    }
    const owner = community?.owner;
    const ownerPhone = this.normalizeEthiopianPhone(owner?.phone_number);
    if (!ownerPhone) {
      return null;
    }

    const { secretKey, isV2 } = this.getChapaConfig();
    if (!secretKey || !isV2) {
      return null;
    }

    const feePct = Number(community.platform_fee_percent || 0);
    const ownerSplitPercent = Math.max(1, Math.min(100, Math.round(100 - feePct)));
    const ownerDisplayName =
      `${owner.first_name || ''} ${owner.last_name || ''}`.trim() ||
      owner.name ||
      owner.username ||
      community.name;

    try {
      const subaccountRef = await this.createChapaSubaccount({
        communityName: community.name,
        accountName: ownerDisplayName,
        bankSlug: 'telebirr',
        accountNumber: ownerPhone,
        ownerSplitPercent,
      });

      if (typeof this.prisma.communities?.update === 'function') {
        await this.prisma.communities
          .update({
            where: { id: community.id },
            data: {
              payout_account_name: ownerDisplayName,
              payout_bank_slug: 'telebirr',
              payout_bank_name: 'Telebirr',
              payout_account_number: ownerPhone,
              chapa_subaccount_ref: subaccountRef,
              payout_updated_at: new Date(),
            },
          })
          .catch(() => null);
      }

      return subaccountRef;
    } catch (err: any) {
      this.logger.warn(
        `Could not auto-create Telebirr subaccount for community ${community.id}: ${err?.message || err}`,
      );
      return null;
    }
  }

  /**
   * Retrieve community owner payout configuration & event earnings ledger (Owner/Admin/Mod).
   */
  async getCommunityPayoutSettings(slug: string, callerId: string) {
    const community = await this.prisma.communities.findFirst({
      where: { slug, deleted_at: null },
      include: {
        owner: {
          select: {
            id: true,
            username: true,
            first_name: true,
            last_name: true,
            name: true,
            phone_number: true,
            phone_verified_at: true,
          },
        },
      },
    });

    if (!community) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Community not found',
      });
    }

    const roles = await this.getCommunityRole(community.id, community.creator_id, callerId);
    if (!roles.isOwner && !roles.isAdmin && !roles.isMod) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Only community owners, admins, or moderators can view payout settings',
      });
    }

    const paidRows = await this.prisma.event_payments.findMany({
      where: {
        status: 'paid',
        event: {
          community_id: community.id,
          deleted_at: null,
        },
      },
      select: {
        amount: true,
        owner_share_amount: true,
        platform_fee_amount: true,
        chapa_subaccount_ref: true,
      },
    });

    let grossRevenue = 0;
    let ownerShareTotal = 0;
    let platformFeeTotal = 0;
    let chapaSplitCount = 0;

    for (const row of paidRows) {
      const amt = Number(row.amount);
      grossRevenue += amt;
      ownerShareTotal +=
        row.owner_share_amount !== null && row.owner_share_amount !== undefined
          ? Number(row.owner_share_amount)
          : amt;
      platformFeeTotal +=
        row.platform_fee_amount !== null && row.platform_fee_amount !== undefined
          ? Number(row.platform_fee_amount)
          : 0;
      if (row.chapa_subaccount_ref) chapaSplitCount += 1;
    }

    const feePercent = Number(community.platform_fee_percent || 0);
    const ownerSharePercent = Math.max(1, Math.min(100, Math.round(100 - feePercent)));
    const ownerFullName =
      `${community.owner.first_name || ''} ${community.owner.last_name || ''}`.trim() ||
      community.owner.name ||
      community.owner.username;

    return {
      communityId: community.id,
      communitySlug: community.slug,
      communityName: community.name,
      isOwner: roles.isOwner,
      owner: {
        id: community.owner.id,
        username: community.owner.username,
        name: ownerFullName,
        phoneNumber: community.owner.phone_number,
        phoneVerified: Boolean(community.owner.phone_verified_at),
      },
      payout: {
        configured: Boolean(community.chapa_subaccount_ref),
        chapaSubaccountRef: community.chapa_subaccount_ref,
        bankSlug: community.payout_bank_slug,
        bankName: community.payout_bank_name,
        accountName: community.payout_account_name,
        accountNumber: community.payout_account_number,
        platformFeePercent: feePercent,
        ownerSharePercent,
        updatedAt: community.payout_updated_at,
      },
      ledger: {
        paidTicketsCount: paidRows.length,
        grossRevenue: Number(grossRevenue.toFixed(2)),
        ownerShareTotal: Number(ownerShareTotal.toFixed(2)),
        platformFeeTotal: Number(platformFeeTotal.toFixed(2)),
        chapaSplitCount,
      },
    };
  }

  /**
   * Configure community owner's receiving Telebirr / bank subaccount on Chapa (Owner only).
   */
  async updateCommunityPayoutSettings(
    slug: string,
    callerId: string,
    dto: UpdateCommunityPayoutDto,
  ) {
    const community = await this.prisma.communities.findFirst({
      where: { slug, deleted_at: null },
    });

    if (!community) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Community not found',
      });
    }

    if (community.creator_id !== callerId) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Only the community owner can configure payout routing',
      });
    }

    const banks = await this.getPayoutBanks('ETB');
    const matchedBank = banks.find((b) => b.slug === dto.bankSlug);
    const resolvedBankName = dto.bankName || matchedBank?.name || dto.bankSlug;
    const isWallet = ['telebirr', 'cbebirr', 'mpesa', 'awashbirr'].includes(
      dto.bankSlug.toLowerCase(),
    );
    const storedAccountNumber = isWallet
      ? this.normalizeEthiopianPhone(dto.accountNumber) || dto.accountNumber.trim()
      : dto.accountNumber.trim();

    const feePercent = Math.max(0, Math.min(50, Math.round(dto.platformFeePercent ?? 0)));
    const ownerSplitPercent = Math.max(1, Math.min(100, 100 - feePercent));

    const subaccountRef = await this.createChapaSubaccount({
      communityName: community.name,
      accountName: dto.accountName.trim(),
      bankSlug: dto.bankSlug.trim(),
      accountNumber: storedAccountNumber,
      ownerSplitPercent,
    });

    await this.prisma.communities.update({
      where: { id: community.id },
      data: {
        payout_account_name: dto.accountName.trim(),
        payout_bank_slug: dto.bankSlug.trim(),
        payout_bank_name: resolvedBankName,
        payout_account_number: storedAccountNumber,
        chapa_subaccount_ref: subaccountRef,
        platform_fee_percent: feePercent,
        payout_updated_at: new Date(),
      },
    });

    const settings = await this.getCommunityPayoutSettings(slug, callerId);
    return {
      ...settings,
      message: `Linked ${resolvedBankName} (${storedAccountNumber}) — ${ownerSplitPercent}% of ticket sales route directly to community owner.`,
    };
  }

  private async getCommunityRole(communityId: string, creatorId: string, userId: string) {
    if (creatorId === userId) {
      return { isOwner: true, isAdmin: true, isMod: true, isMember: true };
    }
    const member = await this.prisma.community_members.findUnique({
      where: {
        community_id_user_id: {
          community_id: communityId,
          user_id: userId,
        },
      },
    });
    if (!member) {
      return { isOwner: false, isAdmin: false, isMod: false, isMember: false };
    }
    return {
      isOwner: false,
      isAdmin: member.role === 'admin',
      isMod: member.role === 'moderator',
      isMember: true,
    };
  }

  /**
   * Initialize Chapa Hosted Checkout for a paid event.
   */
  async initializeEventPayment(
    eventId: string,
    userId: string,
    reqOrigin?: string,
    customReturnUrl?: string,
    paymentMethod?: 'telebirr' | 'cbebirr' | 'mpesa' | 'awashbirr' | 'all',
  ) {
    const {
      secretKey,
      baseUrl,
      isV2,
      isTestMode,
      returnUrl: envReturnUrl,
      callbackUrl: envCallbackUrl,
    } = this.assertChapaConfigured();

    const [event, user] = await Promise.all([
      this.prisma.events.findFirst({
        where: { id: eventId, deleted_at: null },
        include: {
          community: {
            include: {
              owner: {
                select: {
                  id: true,
                  username: true,
                  first_name: true,
                  last_name: true,
                  name: true,
                  phone_number: true,
                  phone_verified_at: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.users.findFirst({
        where: { id: userId, deleted_at: null },
      }),
    ]);

    if (!event) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    if (!user) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'User not found',
      });
    }

    if (event.approval_status !== 'approved') {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Cannot purchase tickets for an event that has not been approved',
      });
    }

    const roles = await this.getCommunityRole(event.community.id, event.community.creator_id, userId);
    if (event.community.is_private && !roles.isMember) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Membership required to join events in this private community',
      });
    }

    const ban = await this.prisma.event_bans.findUnique({
      where: {
        event_id_user_id: {
          event_id: eventId,
          user_id: userId,
        },
      },
    });

    if (ban) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'You are banned from participating in this event',
      });
    }

    const numericPrice = event.price !== null && event.price !== undefined ? Number(event.price) : null;
    if (!numericPrice || numericPrice <= 0) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'This event is free. Use the join endpoint instead.',
      });
    }

    // Check if the user has already paid for this event
    const existingPaid = await this.prisma.event_payments.findFirst({
      where: {
        event_id: eventId,
        user_id: userId,
        status: 'paid',
      },
      orderBy: { paid_at: 'desc' },
    });

    if (existingPaid) {
      const existingParticipant = await this.prisma.event_participants.findUnique({
        where: { event_id_user_id: { event_id: eventId, user_id: userId } },
      });
      return {
        alreadyPaid: true,
        joined: Boolean(existingParticipant),
        payment: this.formatPayment(existingPaid, Boolean(existingParticipant)),
        qrToken: existingPaid.qr_token,
      };
    }

    // Capacity check before redirecting to checkout
    if (event.max_participants !== null) {
      const currentCount = await this.prisma.event_participants.count({
        where: { event_id: eventId },
      });
      if (currentCount >= event.max_participants) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Event is full',
        });
      }
    }

    const txRef = `nx${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    const paymentId = crypto.randomUUID();
    const amountStr = numericPrice.toFixed(2);
    const currency = (event.currency || 'ETB').toUpperCase();

    const originBase = (
      reqOrigin ||
      this.configService.get<string>('NEXT_PUBLIC_API_URL') ||
      'http://localhost:3000'
    ).replace(/\/+$/, '');

    const rawReturnUrl =
      customReturnUrl ||
      envReturnUrl ||
      `${originBase}/api/v1/payments/chapa/return?tx_ref=${encodeURIComponent(txRef)}`;
    const httpsReturnUrl = rawReturnUrl.startsWith('https://') ? rawReturnUrl : undefined;
    const httpsCallbackUrl =
      envCallbackUrl && envCallbackUrl.startsWith('https://') ? envCallbackUrl : undefined;

    const safeUsername = (user.username || 'member').replace(/[^a-zA-Z0-9._-]/g, '');
    const email = user.email?.trim() || `${safeUsername || 'member'}@nexus-app.com`;
    const firstName = this.sanitizeChapaText(user.first_name || user.name?.split(' ')[0] || 'Nexus', 40);
    const lastName = this.sanitizeChapaText(user.last_name || user.name?.split(' ').slice(1).join(' ') || 'Attendee', 40);
    const normalizedPhone = this.normalizeEthiopianPhone(user.phone_number);

    const feePct = Number(event.community.platform_fee_percent || 0);
    const ownerSplitPercent = Math.max(1, Math.min(100, Math.round(100 - feePct)));
    const platformFeeAmount = Number(((numericPrice * feePct) / 100).toFixed(2));
    const ownerShareAmount = Number((numericPrice - platformFeeAmount).toFixed(2));

    let subaccountRef: string | null = event.community.chapa_subaccount_ref || null;
    if (!subaccountRef && currency === 'ETB' && isV2) {
      subaccountRef = await this.ensureCommunityChapaSubaccount(event.community);
    }

    const normalizedPayoutPhone = this.normalizeEthiopianPhone(
      event.community.payout_account_number || event.community.owner?.phone_number,
    );
    const isSelfPayoutAccount = Boolean(
      normalizedPhone &&
        normalizedPayoutPhone &&
        normalizedPhone === normalizedPayoutPhone &&
        (!event.community.payout_bank_slug ||
          ['telebirr', 'cbebirr', 'mpesa', 'awashbirr'].includes(
            event.community.payout_bank_slug.toLowerCase(),
          )),
    );

    if (isSelfPayoutAccount) {
      this.logger.warn(
        `Self-payout detected on event ${eventId}: payer phone matches owner payout wallet. Skipping circular Chapa subaccount split for tx ${txRef}.`,
      );
    }

    let appliedSubaccountRef: string | null = !isSelfPayoutAccount ? subaccountRef : null;

    let preferredMethods: string[] | undefined;
    if (paymentMethod && paymentMethod !== 'all') {
      preferredMethods = isTestMode ? [paymentMethod, 'test'] : [paymentMethod];
    } else if (!paymentMethod && currency === 'ETB') {
      preferredMethods = isTestMode ? ['telebirr', 'test'] : ['telebirr'];
    }

    const buildChapaPayload = (splitRef: string | null): Record<string, any> => {
      const payload: Record<string, any> = isV2
        ? {
            amount: Math.round(numericPrice * 100),
            currency,
            merchant_reference: txRef,
            ...(preferredMethods ? { preferred_payment_methods: preferredMethods } : {}),
            ...(httpsReturnUrl ? { return_url: httpsReturnUrl } : {}),
            ...(httpsCallbackUrl ? { callback_url: httpsCallbackUrl } : {}),
            customer: {
              email,
              first_name: firstName,
              last_name: lastName,
              ...(normalizedPhone ? { phone_number: normalizedPhone } : {}),
            },
            ...(splitRef && currency === 'ETB'
              ? {
                  subaccounts: [
                    {
                      subaccount_reference: splitRef,
                      split_type: 'percentage',
                      split_value: ownerSplitPercent,
                    },
                  ],
                }
              : {}),
            customization: {
              title: 'Nexus Event Pass',
              description: this.sanitizeChapaText(`Ticket for ${event.title}`, 48),
            },
          }
        : {
            amount: amountStr,
            currency,
            email,
            first_name: firstName,
            last_name: lastName,
            tx_ref: txRef,
            ...(httpsReturnUrl ? { return_url: httpsReturnUrl } : {}),
            ...(httpsCallbackUrl ? { callback_url: httpsCallbackUrl } : {}),
            ...(splitRef ? { subaccounts: { id: splitRef } } : {}),
            customization: {
              title: 'Nexus Event Pass',
              description: this.sanitizeChapaText(`Ticket for ${event.title}`, 48),
            },
          };

      if (!isV2 && normalizedPhone) {
        payload.phone_number = normalizedPhone;
      }
      return payload;
    };

    if (isV2 && Math.round(numericPrice * 100) < 100) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Chapa API v2 requires a minimum ticket price of 1.00.',
      });
    }

    const initializeEndpoint = isV2
      ? `${baseUrl}/v2/payments/hosted`
      : `${baseUrl}/v1/transaction/initialize`;

    let chapaData: any;
    try {
      const executeInitialize = async (refToUse: string | null, idemSuffix = '') => {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        };
        if (isV2) {
          headers['Idempotency-Key'] = `${txRef}${idemSuffix}`;
        }
        const resp = await fetch(initializeEndpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildChapaPayload(refToUse)),
        });
        const json = await resp.json().catch(() => null);
        return { resp, json };
      };

      let { resp: response, json } = await executeInitialize(appliedSubaccountRef);
      chapaData = json;
      let checkoutUrlCandidate: string | undefined =
        chapaData?.data?.checkout_url || chapaData?.checkout_url;

      // Resilient fallback: if Chapa rejects split/subaccount (e.g. self-wallet or KYC limit), retry direct checkout
      if (
        (!response.ok || chapaData?.status !== 'success' || !checkoutUrlCandidate) &&
        appliedSubaccountRef
      ) {
        const errStr = JSON.stringify(chapaData?.message || chapaData || '').toLowerCase();
        if (
          errStr.includes('subaccount') ||
          errStr.includes('split') ||
          errStr.includes('self') ||
          errStr.includes('same account')
        ) {
          this.logger.warn(
            `Retrying Chapa initialize without subaccount after split error on ${txRef}: ${errStr}`,
          );
          appliedSubaccountRef = null;
          const retry = await executeInitialize(null, '-nosplit');
          response = retry.resp;
          chapaData = retry.json;
          checkoutUrlCandidate =
            chapaData?.data?.checkout_url || chapaData?.checkout_url;
        }
      }

      if (!response.ok || chapaData?.status !== 'success' || !checkoutUrlCandidate) {
        const msg =
          (typeof chapaData?.message === 'string' && chapaData.message) ||
          JSON.stringify(chapaData?.message || chapaData || `HTTP ${response.status}`);
        this.logger.error(`Chapa initialize failed (${response.status}): ${msg}`);
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Chapa checkout initialization failed: ${msg}`,
        });
      }
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      this.logger.error(`Chapa network error on initialize: ${err?.message || err}`);
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Could not reach Chapa payment gateway. Check your internet connection and CHAPA_SECRET_KEY.',
      });
    }

    const checkoutUrl: string = chapaData?.data?.checkout_url || chapaData?.checkout_url;
    const providerRef: string | null =
      chapaData?.data?.payment_reference || chapaData?.data?.chapa_reference || null;

    const payment = await this.prisma.event_payments.create({
      data: {
        id: paymentId,
        event_id: eventId,
        user_id: userId,
        tx_ref: txRef,
        provider: 'chapa',
        provider_ref: providerRef,
        checkout_url: checkoutUrl,
        amount: numericPrice,
        currency,
        status: 'pending',
        recipient_user_id: event.community.creator_id,
        chapa_subaccount_ref: appliedSubaccountRef,
        owner_share_amount: ownerShareAmount,
        platform_fee_amount: platformFeeAmount,
      },
    });

    return {
      alreadyPaid: false,
      paymentId: payment.id,
      txRef: payment.tx_ref,
      checkoutUrl,
      returnUrl: httpsReturnUrl || null,
      amount: Number(payment.amount),
      currency: payment.currency,
      ownerShareAmount,
      platformFeeAmount,
      chapaSubaccountRef: appliedSubaccountRef,
      selfPayoutDetected: isSelfPayoutAccount,
    };
  }

  /**
   * Verify transaction with Chapa API, generate signed QR token, add attendee to event, and notify.
   */
  async verifyChapaPayment(txRef: string, requesterUserId?: string) {
    const payment = await this.prisma.event_payments.findUnique({
      where: { tx_ref: txRef },
      include: {
        event: {
          include: {
            location: {
              select: { place_name: true },
            },
            community: {
              include: {
                owner: {
                  select: {
                    name: true,
                    first_name: true,
                    last_name: true,
                  },
                },
              },
            },
          },
        },
        user: {
          select: {
            id: true,
            username: true,
            first_name: true,
            last_name: true,
            name: true,
            email: true,
            phone_number: true,
          },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Payment transaction not found',
      });
    }

    if (requesterUserId && payment.user_id !== requesterUserId) {
      const roles = await this.getCommunityRole(
        payment.event.community_id,
        payment.event.community.creator_id,
        requesterUserId,
      );
      if (!roles.isOwner && !roles.isAdmin && !roles.isMod) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'You do not have permission to verify this payment',
        });
      }
    }

    // Idempotent fast path if already verified
    if (payment.status === 'paid') {
      const participant = await this.prisma.event_participants.findUnique({
        where: {
          event_id_user_id: {
            event_id: payment.event_id,
            user_id: payment.user_id,
          },
        },
      });
      return {
        verified: true,
        alreadyVerified: true,
        eventId: payment.event_id,
        qrToken: payment.qr_token,
        payment: this.formatPayment(payment, Boolean(participant)),
      };
    }

    const { secretKey, baseUrl, isV2 } = this.assertChapaConfigured();
    const verifyLookupRef = payment.provider_ref || txRef;
    const verifyEndpoint = isV2
      ? `${baseUrl}/v2/payments/${encodeURIComponent(verifyLookupRef)}/verify`
      : `${baseUrl}/v1/transaction/verify/${encodeURIComponent(txRef)}`;

    let verifyJson: any;
    try {
      const response = await fetch(verifyEndpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secretKey}`,
        },
      });
      verifyJson = await response.json().catch(() => null);
      if (!response.ok || verifyJson?.status !== 'success') {
        const msg = verifyJson?.message || `HTTP ${response.status}`;
        return {
          verified: false,
          status: payment.status,
          message: typeof msg === 'string' ? msg : 'Payment has not been completed yet.',
          eventId: payment.event_id,
          payment: this.formatPayment(payment, false),
        };
      }
    } catch (err: any) {
      this.logger.error(`Chapa verify error for ${txRef}: ${err?.message || err}`);
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Could not reach Chapa verification API.',
      });
    }

    const remoteData = verifyJson?.data;
    const remoteStatus = String(remoteData?.status || '').toLowerCase();
    const isRemoteSuccess = ['success', 'succeeded', 'paid', 'completed'].includes(remoteStatus);

    if (!remoteData || !isRemoteSuccess) {
      if (remoteStatus === 'failed' || remoteStatus === 'cancelled' || remoteStatus === 'canceled') {
        await this.prisma.event_payments.update({
          where: { id: payment.id },
          data: { status: remoteStatus === 'failed' ? 'failed' : 'canceled' },
        });
      }
      return {
        verified: false,
        status: remoteStatus || 'pending',
        message: 'Payment has not succeeded yet.',
        eventId: payment.event_id,
        payment: this.formatPayment(payment, false),
      };
    }

    const paidAmount = Number(remoteData.amount);
    const expectedAmount = Number(payment.amount);
    const expectedComparable = isV2 ? Math.round(expectedAmount * 100) : expectedAmount;
    const remoteCurrency = String(remoteData.currency || payment.currency).toUpperCase();

    if (
      Number.isNaN(paidAmount) ||
      paidAmount + 0.001 < expectedComparable ||
      remoteCurrency !== payment.currency.toUpperCase()
    ) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Verified Chapa amount or currency does not match the event price.',
      });
    }

    const qrToken = this.generateQrToken({
      v: 1,
      pid: payment.id,
      eid: payment.event_id,
      uid: payment.user_id,
      ref: payment.tx_ref,
    });

    const { updatedPayment, newlyPaid } = await this.prisma.$transaction(async (tx) => {
      const latest = await tx.event_payments.findUnique({ where: { id: payment.id } });
      if (latest && latest.status === 'paid') {
        await tx.event_participants.upsert({
          where: {
            event_id_user_id: {
              event_id: payment.event_id,
              user_id: payment.user_id,
            },
          },
          create: { event_id: payment.event_id, user_id: payment.user_id },
          update: {},
        });
        return { updatedPayment: latest, newlyPaid: false };
      }

      const updated = await tx.event_payments.update({
        where: { id: payment.id },
        data: {
          status: 'paid',
          provider_ref:
            remoteData.chapa_reference ||
            remoteData.reference ||
            payment.provider_ref ||
            null,
          qr_token: qrToken,
          paid_at: new Date(),
        },
      });

      await tx.event_participants.upsert({
        where: {
          event_id_user_id: {
            event_id: payment.event_id,
            user_id: payment.user_id,
          },
        },
        create: {
          event_id: payment.event_id,
          user_id: payment.user_id,
        },
        update: {},
      });

      return { updatedPayment: updated, newlyPaid: true };
    });

    if (newlyPaid) {
      const amountLabel = `${Number(updatedPayment.amount)} ${updatedPayment.currency}`;
      const ownerShareVal =
        updatedPayment.owner_share_amount !== null &&
        updatedPayment.owner_share_amount !== undefined
          ? Number(updatedPayment.owner_share_amount)
          : Number(updatedPayment.amount);
      const ownerShareLabel = `${ownerShareVal} ${updatedPayment.currency}`;
      const attendeeName =
        payment.user.first_name ||
        payment.user.name ||
        (payment.user.username ? `@${payment.user.username}` : 'Customer');
      const communityName = payment.event.community?.name || 'Nexus Community';
      const organizerName =
        payment.event.community?.owner?.name ||
        [payment.event.community?.owner?.first_name, payment.event.community?.owner?.last_name]
          .filter(Boolean)
          .join(' ') ||
        communityName;
      const venueName = payment.event.location?.place_name || null;
      const startsAtLabel = new Date(payment.event.starts_at).toLocaleString('en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Africa/Addis_Ababa',
      });
      const paidAtLabel = new Date(updatedPayment.paid_at || Date.now()).toLocaleString('en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Africa/Addis_Ababa',
      });
      const chapaRef = updatedPayment.provider_ref || null;
      const receiptRefLabel = chapaRef ? `${chapaRef} (${payment.tx_ref})` : payment.tx_ref;
      const methodRaw = remoteData?.payment_method || remoteData?.mode || '';
      const methodLabel = methodRaw
        ? `Chapa (${String(methodRaw).toUpperCase()})`
        : 'Chapa';
      const venueSuffix = venueName ? ` Venue: ${venueName}.` : '';

      await this.notificationsService
        .createAndDispatchNotification({
          userId: payment.user_id,
          type: 'event_payment',
          title: 'Chapa Receipt & Ticket Confirmed',
          message: `Paid ${amountLabel} via ${methodLabel} to ${organizerName} for "${payment.event.title}" (${communityName}). Starts ${startsAtLabel}.${venueSuffix} Ref: ${receiptRefLabel}. Open My Tickets for your QR pass.`,
          relatedEntityType: 'event',
          relatedEntityId: payment.event_id,
          data: {
            slug: payment.event.community.slug,
            txRef: payment.tx_ref,
            providerRef: chapaRef,
          },
        })
        .catch(() => null);

      await this.sendPaymentTicketEmail({
        toEmail: payment.user.email,
        attendeeName,
        eventTitle: payment.event.title,
        communityName,
        organizerName,
        venueName,
        startsAt: payment.event.starts_at,
        paidAt: updatedPayment.paid_at,
        amountLabel,
        methodLabel,
        badgeText: 'PAID VIA CHAPA',
        txRef: payment.tx_ref,
        providerRef: chapaRef,
        qrToken: updatedPayment.qr_token,
      });

      if (payment.event.creator_id !== payment.user_id) {
        const isCreatorAlsoOwner =
          payment.event.community.creator_id === payment.event.creator_id;
        await this.notificationsService
          .createAndDispatchNotification({
            userId: payment.event.creator_id,
            type: 'event_join',
            title: 'New Paid Registration',
            message: isCreatorAlsoOwner
              ? `${attendeeName} paid ${amountLabel} for "${payment.event.title}" (Owner share: ${ownerShareLabel}).`
              : `${attendeeName} paid ${amountLabel} and joined "${payment.event.title}".`,
            relatedEntityType: 'event',
            relatedEntityId: payment.event_id,
            data: { slug: payment.event.community.slug },
          })
          .catch(() => null);
      }

      if (
        payment.event.community.creator_id !== payment.user_id &&
        payment.event.community.creator_id !== payment.event.creator_id
      ) {
        await this.notificationsService
          .createAndDispatchNotification({
            userId: payment.event.community.creator_id,
            type: 'event_payment',
            title: 'Community Event Ticket Sale',
            message: `${attendeeName} paid ${amountLabel} for "${payment.event.title}". Community owner share: ${ownerShareLabel}.`,
            relatedEntityType: 'event',
            relatedEntityId: payment.event_id,
            data: { slug: payment.event.community.slug, txRef: payment.tx_ref },
          })
          .catch(() => null);
      }
    }

    return {
      verified: true,
      alreadyVerified: !newlyPaid,
      eventId: payment.event_id,
      qrToken: updatedPayment.qr_token,
      payment: this.formatPayment(updatedPayment, true),
    };
  }

  /**
   * Handle Chapa async webhook (verifies signature if secret configured + re-verifies with Chapa API).
   */
  async handleChapaWebhook(
    rawBody: Buffer | undefined,
    body: any,
    headers: Record<string, string | string[] | undefined>,
  ) {
    const { webhookSecret } = this.getChapaConfig();
    if (
      webhookSecret &&
      !webhookSecret.includes('your-chapa-webhook-secret') &&
      !webhookSecret.includes('REPLACE_ME')
    ) {
      const xSig = String(headers['x-chapa-signature'] || '').trim();
      const chapaSig = String(headers['chapa-signature'] || '').trim();

      const expectedPayloadSig = crypto
        .createHmac('sha256', webhookSecret)
        .update(rawBody || Buffer.from(JSON.stringify(body || {}), 'utf8'))
        .digest('hex');

      const expectedSecretSig = crypto
        .createHmac('sha256', webhookSecret)
        .update(webhookSecret)
        .digest('hex');

      const matchesPayload =
        xSig.length === expectedPayloadSig.length &&
        crypto.timingSafeEqual(Buffer.from(xSig), Buffer.from(expectedPayloadSig));

      const matchesSecret =
        chapaSig.length === expectedSecretSig.length &&
        crypto.timingSafeEqual(Buffer.from(chapaSig), Buffer.from(expectedSecretSig));

      if (!matchesPayload && !matchesSecret) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'Invalid Chapa webhook signature',
        });
      }
    }

    const txRef = body?.tx_ref || body?.data?.tx_ref;
    if (typeof txRef === 'string' && txRef.trim()) {
      await this.verifyChapaPayment(txRef.trim()).catch((err) => {
        this.logger.warn(`Webhook verification failed for ${txRef}: ${err?.message || err}`);
      });
    }

    return { received: true };
  }

  /**
   * List authenticated user's event tickets & passes (both paid tickets and free joined events),
   * sorted by upcoming start date/time (closest first), with passed events after active ones.
   */
  async getMyTickets(userId: string) {
    const [payments, participations] = await Promise.all([
      this.prisma.event_payments.findMany({
        where: {
          user_id: userId,
          status: 'paid',
          event: { deleted_at: null },
        },
        orderBy: { paid_at: 'desc' },
        include: {
          event: {
            include: {
              community: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  creator_id: true,
                  profile_picture_url: true,
                  category: { select: { id: true, name: true } },
                },
              },
              location: true,
              participants: {
                where: { user_id: userId },
                select: { user_id: true },
              },
              _count: {
                select: { participants: true },
              },
            },
          },
        },
      }),
      typeof this.prisma.event_participants?.findMany === 'function'
        ? this.prisma.event_participants.findMany({
            where: {
              user_id: userId,
              event: {
                deleted_at: null,
                approval_status: 'approved',
              },
            },
            include: {
              event: {
                include: {
                  community: {
                    select: {
                      id: true,
                      name: true,
                      slug: true,
                      creator_id: true,
                      profile_picture_url: true,
                      category: { select: { id: true, name: true } },
                    },
                  },
                  location: true,
                  _count: {
                    select: { participants: true },
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const formatTicketEvent = (ev: any) => {
      const numericPrice = ev.price !== null && ev.price !== undefined ? Number(ev.price) : null;
      const isPaid = numericPrice !== null && !Number.isNaN(numericPrice) && numericPrice > 0;
      return {
        id: ev.id,
        title: ev.title,
        startsAt: ev.starts_at,
        endsAt: ev.ends_at,
        coverImageUrl: ev.cover_image_url,
        price: isPaid ? numericPrice : null,
        currency: isPaid ? (ev.currency || 'ETB') : null,
        isPaid,
        participantsCount: ev._count?.participants ?? 0,
        category: ev.community?.category ?? null,
        community: ev.community
          ? {
              id: ev.community.id,
              name: ev.community.name,
              slug: ev.community.slug,
              profile_picture_url: ev.community.profile_picture_url,
              category: ev.community.category ?? null,
            }
          : null,
        location: ev.location,
      };
    };

    const ticketsByEventId = new Map<string, any>();

    for (const p of payments) {
      if (!p.event) continue;
      const isParticipant = Array.isArray(p.event.participants) && p.event.participants.length > 0;
      if (p.provider === 'free_rsvp' && !isParticipant) {
        continue;
      }
      if (!ticketsByEventId.has(p.event_id)) {
        ticketsByEventId.set(p.event_id, {
          ...this.formatPayment(p, isParticipant),
          event: formatTicketEvent(p.event),
        });
      }
    }

    for (const part of participations as any[]) {
      const ev = part?.event;
      if (!ev || ticketsByEventId.has(ev.id)) continue;

      const numericPrice = ev.price !== null && ev.price !== undefined ? Number(ev.price) : null;
      const isFreeEvent = numericPrice === null || Number.isNaN(numericPrice) || numericPrice <= 0;
      if (!isFreeEvent) continue;

      const txRef = `free:${ev.id}:${userId}`;
      const qrToken = this.generateQrToken({
        v: 1,
        pid: 'free',
        eid: ev.id,
        uid: userId,
        ref: txRef,
      });

      ticketsByEventId.set(ev.id, {
        id: `free-${ev.id}`,
        eventId: ev.id,
        userId,
        txRef,
        provider: 'free_rsvp',
        providerRef: null,
        checkoutUrl: null,
        amount: 0,
        currency: 'ETB',
        status: 'paid',
        qrToken,
        paidAt: part.joined_at,
        checkedInAt: null,
        checkedInBy: null,
        recipientUserId: ev.community?.creator_id ?? null,
        chapaSubaccountRef: null,
        ownerShareAmount: 0,
        platformFeeAmount: 0,
        createdAt: part.joined_at,
        isActiveParticipant: true,
        event: formatTicketEvent(ev),
      });
    }

    const nowMs = Date.now();
    const isTicketPassed = (t: any) => {
      const starts = t.event?.startsAt ? new Date(t.event.startsAt) : null;
      const ends = t.event?.endsAt ? new Date(t.event.endsAt) : null;
      if (!starts || Number.isNaN(starts.getTime())) return false;
      const now = new Date(nowMs);
      const isSameDay =
        starts.getFullYear() === now.getFullYear() &&
        starts.getMonth() === now.getMonth() &&
        starts.getDate() === now.getDate();
      const isOngoing = starts.getTime() <= nowMs && Boolean(ends && ends.getTime() > nowMs);
      const cutoff = ends ? ends.getTime() : starts.getTime() + 3 * 3600 * 1000;
      return !isSameDay && !isOngoing && cutoff < nowMs;
    };

    return Array.from(ticketsByEventId.values()).sort((a, b) => {
      const passedA = isTicketPassed(a);
      const passedB = isTicketPassed(b);
      if (passedA !== passedB) return passedA ? 1 : -1;

      const startA = a.event?.startsAt ? new Date(a.event.startsAt).getTime() : Number.MAX_SAFE_INTEGER;
      const startB = b.event?.startsAt ? new Date(b.event.startsAt).getTime() : Number.MAX_SAFE_INTEGER;
      if (!passedA) {
        return startA - startB;
      }
      return startB - startA;
    });
  }

  /**
   * List paid attendees & check-in summary for an event (Community Owner/Admin/Mod only).
   */
  async getEventPaymentsAdmin(eventId: string, adminUserId: string) {
    const event = await this.prisma.events.findFirst({
      where: { id: eventId, deleted_at: null },
      include: {
        community: {
          select: {
            id: true,
            name: true,
            slug: true,
            creator_id: true,
            payout_account_name: true,
            payout_bank_name: true,
            payout_account_number: true,
            chapa_subaccount_ref: true,
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    const roles = await this.getCommunityRole(
      event.community.id,
      event.community.creator_id,
      adminUserId,
    );
    if (!roles.isOwner && !roles.isAdmin && !roles.isMod) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Only community owners, admins, or moderators can manage event tickets',
      });
    }

    const [payments, participants] = await Promise.all([
      this.prisma.event_payments.findMany({
        where: { event_id: eventId, status: 'paid' },
        orderBy: { paid_at: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              username: true,
              first_name: true,
              last_name: true,
              name: true,
              email: true,
              phone_number: true,
              profile_picture_url: true,
            },
          },
          checked_in_user: {
            select: {
              id: true,
              username: true,
              first_name: true,
              last_name: true,
              name: true,
            },
          },
        },
      }),
      this.prisma.event_participants.findMany({
        where: { event_id: eventId },
        select: { user_id: true },
      }),
    ]);

    const activeSet = new Set(participants.map((p) => p.user_id));

    let totalRevenue = 0;
    let ownerShareTotal = 0;
    let checkedInCount = 0;
    let canceledAfterPayingCount = 0;

    const formatted = payments.map((p) => {
      const amt = Number(p.amount);
      totalRevenue += amt;
      ownerShareTotal +=
        p.owner_share_amount !== null && p.owner_share_amount !== undefined
          ? Number(p.owner_share_amount)
          : amt;
      if (p.checked_in_at) checkedInCount += 1;
      const isActiveParticipant = activeSet.has(p.user_id);
      if (!isActiveParticipant) canceledAfterPayingCount += 1;

      return {
        ...this.formatPayment(p, isActiveParticipant),
        user: p.user,
        checkedInByUser: p.checked_in_user,
      };
    });

    return {
      event: {
        id: event.id,
        title: event.title,
        startsAt: event.starts_at,
        endsAt: event.ends_at,
        price: event.price !== null ? Number(event.price) : null,
        currency: event.currency || 'ETB',
        community: {
          id: event.community.id,
          name: event.community.name,
          slug: event.community.slug,
        },
      },
      summary: {
        totalPaidCount: payments.length,
        checkedInCount,
        pendingCheckInCount: Math.max(0, payments.length - checkedInCount - canceledAfterPayingCount),
        canceledAfterPayingCount,
        totalRevenue: Number(totalRevenue.toFixed(2)),
        ownerShareTotal: Number(ownerShareTotal.toFixed(2)),
        currency: event.currency || 'ETB',
      },
      payout: {
        configured: Boolean(event.community.chapa_subaccount_ref),
        recipientName: event.community.payout_account_name ?? null,
        bankName: event.community.payout_bank_name ?? null,
        accountNumber: event.community.payout_account_number ?? null,
        subaccountRef: event.community.chapa_subaccount_ref ?? null,
      },
      payments: formatted,
    };
  }

  /**
   * Scan & verify a user's QR ticket at the gate and mark attendance checked in.
   */
  async checkInEventTicket(eventId: string, adminUserId: string, qrData: string) {
    const event = await this.prisma.events.findFirst({
      where: { id: eventId, deleted_at: null },
      include: {
        community: {
          select: {
            id: true,
            name: true,
            slug: true,
            creator_id: true,
            payout_account_name: true,
            payout_bank_name: true,
            payout_account_number: true,
            chapa_subaccount_ref: true,
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    const roles = await this.getCommunityRole(
      event.community.id,
      event.community.creator_id,
      adminUserId,
    );
    if (!roles.isOwner && !roles.isAdmin && !roles.isMod) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Only community owners, admins, or moderators can check in attendees',
      });
    }

    const trimmed = qrData.trim();
    let payment: any = null;

    if (trimmed.startsWith('NEXUS1.')) {
      const decoded = this.verifyQrToken(trimmed);
      if (!decoded) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Invalid or tampered QR ticket signature',
        });
      }

      if (decoded.eid !== eventId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'This QR ticket is for a different event',
        });
      }

      if (decoded.pid === 'free') {
        const expectedFreeRef = `free:${eventId}:${decoded.uid}`;
        if (decoded.ref !== expectedFreeRef) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Invalid free event QR pass reference',
          });
        }

        const numericEventPrice =
          event.price !== null && event.price !== undefined ? Number(event.price) : null;
        if (numericEventPrice !== null && !Number.isNaN(numericEventPrice) && numericEventPrice > 0) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Free RSVP pass cannot be used for a paid event',
          });
        }

        payment = await this.prisma.event_payments.findFirst({
          where: {
            event_id: eventId,
            user_id: decoded.uid,
            tx_ref: expectedFreeRef,
          },
          include: {
            user: {
              select: {
                id: true,
                username: true,
                first_name: true,
                last_name: true,
                name: true,
                email: true,
                profile_picture_url: true,
              },
            },
          },
        });

        if (!payment) {
          const participant = await this.prisma.event_participants.findUnique({
            where: {
              event_id_user_id: {
                event_id: eventId,
                user_id: decoded.uid,
              },
            },
            include: {
              user: {
                select: {
                  id: true,
                  username: true,
                  first_name: true,
                  last_name: true,
                  name: true,
                  email: true,
                  profile_picture_url: true,
                },
              },
            },
          });

          if (!participant) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: 'Attendee is not currently joined to this free event',
            });
          }

          payment = await this.prisma.event_payments.create({
            data: {
              id: crypto.randomUUID(),
              event_id: eventId,
              user_id: decoded.uid,
              tx_ref: expectedFreeRef,
              provider: 'free_rsvp',
              provider_ref: 'free_rsvp',
              amount: 0,
              currency: 'ETB',
              status: 'paid',
              qr_token: trimmed,
              paid_at: participant.joined_at || new Date(),
              recipient_user_id: event.community.creator_id,
              owner_share_amount: 0,
              platform_fee_amount: 0,
            },
            include: {
              user: {
                select: {
                  id: true,
                  username: true,
                  first_name: true,
                  last_name: true,
                  name: true,
                  email: true,
                  profile_picture_url: true,
                },
              },
            },
          });
        }
      } else {
        payment = await this.prisma.event_payments.findUnique({
          where: { id: decoded.pid },
          include: {
            user: {
              select: {
                id: true,
                username: true,
                first_name: true,
                last_name: true,
                name: true,
                email: true,
                profile_picture_url: true,
              },
            },
          },
        });

        if (
          !payment ||
          payment.event_id !== eventId ||
          payment.user_id !== decoded.uid ||
          payment.tx_ref !== decoded.ref
        ) {
          throw new NotFoundException({
            code: ErrorCode.NOT_FOUND,
            message: 'Matching payment record for this QR ticket was not found',
          });
        }
      }
    } else {
      // Manual lookup by tx_ref or exact qr_token
      payment = await this.prisma.event_payments.findFirst({
        where: {
          event_id: eventId,
          OR: [{ tx_ref: trimmed }, { qr_token: trimmed }],
        },
        include: {
          user: {
            select: {
              id: true,
              username: true,
              first_name: true,
              last_name: true,
              name: true,
              email: true,
              profile_picture_url: true,
            },
          },
        },
      });

      if (!payment) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: 'No ticket found matching that reference for this event',
        });
      }
    }

    if (payment.status !== 'paid') {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `Ticket payment status is "${payment.status}", not paid`,
      });
    }

    // Check event ban
    const ban = await this.prisma.event_bans.findUnique({
      where: {
        event_id_user_id: {
          event_id: eventId,
          user_id: payment.user_id,
        },
      },
    });
    if (ban) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Attendee is banned from this event',
      });
    }

    // Require active event participation (canceled RSVP pauses check-in until free rejoin)
    const activeParticipant = await this.prisma.event_participants.findUnique({
      where: {
        event_id_user_id: {
          event_id: eventId,
          user_id: payment.user_id,
        },
      },
    });

    if (!activeParticipant) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Ticket is paid, but the attendee canceled their RSVP. Ask them to tap Rejoin (free) in the app to reactivate entry.',
      });
    }

    // Prevent double entry if already checked in
    if (payment.checked_in_at) {
      return {
        status: 'already_checked_in',
        alreadyCheckedIn: true,
        message: `Already checked in at ${new Date(payment.checked_in_at).toLocaleString()}`,
        checkedInAt: payment.checked_in_at,
        attendee: payment.user,
        payment: this.formatPayment(payment, true),
      };
    }

    const now = new Date();
    const atomicUpdate = await this.prisma.event_payments.updateMany({
      where: {
        id: payment.id,
        status: 'paid',
        checked_in_at: null,
      },
      data: {
        checked_in_at: now,
        checked_in_by: adminUserId,
      },
    });

    if (atomicUpdate.count === 0) {
      const refreshed = await this.prisma.event_payments.findUnique({
        where: { id: payment.id },
      });
      return {
        status: 'already_checked_in',
        alreadyCheckedIn: true,
        message: 'Already checked in moments ago',
        checkedInAt: refreshed?.checked_in_at || now,
        attendee: payment.user,
        payment: this.formatPayment(refreshed || payment, true),
      };
    }

    const updatedPayment = await this.prisma.event_payments.findUnique({
      where: { id: payment.id },
    });

    await this.notificationsService
      .createAndDispatchNotification({
        userId: payment.user_id,
        type: 'event_checked_in',
        title: 'Checked In at Gate',
        message: `You are checked in to "${event.title}". Enjoy the event!`,
        relatedEntityType: 'event',
        relatedEntityId: event.id,
        data: { slug: event.community.slug, txRef: payment.tx_ref },
      })
      .catch(() => null);

    return {
      status: 'checked_in',
      alreadyCheckedIn: false,
      message: 'Check-in approved',
      checkedInAt: now,
      attendee: payment.user,
      payment: this.formatPayment(updatedPayment || { ...payment, checked_in_at: now }, true),
    };
  }

  /**
   * Issue a complimentary / owner-sponsored event QR pass (avoids circular self-payments and Chapa fees).
   */
  async grantEventPass(eventId: string, adminUserId: string, dto: GrantEventPassDto) {
    const event = await this.prisma.events.findFirst({
      where: { id: eventId, deleted_at: null },
      include: {
        community: {
          select: { id: true, name: true, slug: true, creator_id: true, is_private: true },
        },
      },
    });

    if (!event) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    const roles = await this.getCommunityRole(
      event.community.id,
      event.community.creator_id,
      adminUserId,
    );
    if (!roles.isOwner && !roles.isAdmin) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Only community owners or admins can issue complimentary event passes',
      });
    }

    const rawIdentifier = dto.identifier.trim();
    const cleanedUsername = rawIdentifier.startsWith('@') ? rawIdentifier.slice(1) : rawIdentifier;
    const localPhone = this.normalizeEthiopianPhone(rawIdentifier);
    const e164Phone = localPhone ? `+251${localPhone.slice(1)}` : undefined;

    const orConditions: any[] = [
      { username: { equals: cleanedUsername, mode: 'insensitive' } },
      { email: { equals: rawIdentifier.toLowerCase(), mode: 'insensitive' } },
    ];
    if (localPhone) orConditions.push({ phone_number: localPhone });
    if (e164Phone) orConditions.push({ phone_number: e164Phone });

    const targetUser = await this.prisma.users.findFirst({
      where: {
        deleted_at: null,
        OR: orConditions,
      },
      select: {
        id: true,
        username: true,
        first_name: true,
        last_name: true,
        name: true,
        email: true,
        phone_number: true,
        profile_picture_url: true,
      },
    });

    if (!targetUser) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'No active user found matching that @username, email, or phone number',
      });
    }

    const ban = await this.prisma.event_bans.findUnique({
      where: {
        event_id_user_id: {
          event_id: eventId,
          user_id: targetUser.id,
        },
      },
    });
    if (ban) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'This user is banned from the event',
      });
    }

    const existingPaid = await this.prisma.event_payments.findFirst({
      where: {
        event_id: eventId,
        user_id: targetUser.id,
        status: 'paid',
      },
      orderBy: { paid_at: 'desc' },
    });

    if (existingPaid) {
      await this.prisma.event_participants.upsert({
        where: {
          event_id_user_id: {
            event_id: eventId,
            user_id: targetUser.id,
          },
        },
        create: { event_id: eventId, user_id: targetUser.id },
        update: {},
      });
      return {
        alreadyPaid: true,
        message: `@${targetUser.username} already has an active pass for this event.`,
        attendee: targetUser,
        payment: this.formatPayment(existingPaid, true),
      };
    }

    const paymentId = crypto.randomUUID();
    const txRef = `comp${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    const qrToken = this.generateQrToken({
      v: 1,
      pid: paymentId,
      eid: eventId,
      uid: targetUser.id,
      ref: txRef,
    });
    const now = new Date();
    const currency = (event.currency || 'ETB').toUpperCase();

    const createdPayment = await this.prisma.$transaction(async (tx) => {
      const created = await tx.event_payments.create({
        data: {
          id: paymentId,
          event_id: eventId,
          user_id: targetUser.id,
          tx_ref: txRef,
          provider: 'owner_comp',
          provider_ref: dto.note?.trim() || 'owner_comp',
          amount: 0,
          currency,
          status: 'paid',
          qr_token: qrToken,
          paid_at: now,
          recipient_user_id: event.community.creator_id,
          owner_share_amount: 0,
          platform_fee_amount: 0,
        },
      });

      await tx.event_participants.upsert({
        where: {
          event_id_user_id: {
            event_id: eventId,
            user_id: targetUser.id,
          },
        },
        create: {
          event_id: eventId,
          user_id: targetUser.id,
        },
        update: {},
      });

      return created;
    });

    const recipientName =
      targetUser.first_name ||
      targetUser.name ||
      (targetUser.username ? `@${targetUser.username}` : 'Friend');

    await this.notificationsService
      .createAndDispatchNotification({
        userId: targetUser.id,
        type: 'event_payment',
        title: 'Complimentary Event Pass',
        message: `You received a free organizer pass for "${event.title}". Your QR entry pass is ready!`,
        relatedEntityType: 'event',
        relatedEntityId: event.id,
        data: { slug: event.community.slug, txRef },
      })
      .catch(() => null);

    if (targetUser.phone_number && this.smsService) {
      await this.smsService
        .sendSms({
          to: targetUser.phone_number,
          message: this.formatTicketSms({
            attendeeName: recipientName,
            eventTitle: event.title,
            amountLabel: 'Free Pass',
            startsAt: event.starts_at,
            refCode: txRef,
          }),
        })
        .catch(() => null);
    }

    await this.sendPaymentTicketEmail({
      toEmail: targetUser.email,
      attendeeName: recipientName,
      eventTitle: event.title,
      communityName: event.community?.name || 'Nexus Community',
      startsAt: event.starts_at,
      paidAt: createdPayment.paid_at,
      amountLabel: 'Free (Comp Pass)',
      methodLabel: 'Organizer Pass',
      badgeText: 'COMPLIMENTARY PASS',
      txRef,
      qrToken: createdPayment.qr_token,
    });

    return {
      alreadyPaid: false,
      message: `Issued complimentary QR pass to @${targetUser.username}`,
      attendee: targetUser,
      payment: this.formatPayment(createdPayment, true),
    };
  }

  private resolveCommunityTelebirrTarget(community: any) {
    const owner = community?.owner;
    const ownerFullName =
      `${owner?.first_name || ''} ${owner?.last_name || ''}`.trim() ||
      owner?.name ||
      owner?.username ||
      community?.name ||
      'Community Owner';

    const usesConfiguredTelebirr =
      Boolean(community?.payout_account_number) &&
      (!community?.payout_bank_slug || community.payout_bank_slug === 'telebirr');

    const rawPhone = usesConfiguredTelebirr
      ? community.payout_account_number
      : owner?.phone_number || community?.payout_account_number;

    const recipientPhone = this.normalizeEthiopianPhone(rawPhone) || null;
    const recipientName =
      usesConfiguredTelebirr && community?.payout_account_name
        ? community.payout_account_name
        : ownerFullName;

    return { recipientPhone, recipientName };
  }

  /**
   * Return community owner's real Telebirr receiving details for direct P2P student/local transfers.
   */
  async getDirectTransferInfo(eventId: string, userId: string) {
    const [event, user] = await Promise.all([
      this.prisma.events.findFirst({
        where: { id: eventId, deleted_at: null },
        include: {
          community: {
            include: {
              owner: {
                select: {
                  id: true,
                  username: true,
                  first_name: true,
                  last_name: true,
                  name: true,
                  phone_number: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.users.findFirst({
        where: { id: userId, deleted_at: null },
        select: { id: true, phone_number: true },
      }),
    ]);

    if (!event) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    if (!user) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'User not found',
      });
    }

    if (event.approval_status !== 'approved') {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Cannot purchase tickets for an unapproved event',
      });
    }

    const roles = await this.getCommunityRole(event.community.id, event.community.creator_id, userId);
    if (event.community.is_private && !roles.isMember) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Membership required to join events in this private community',
      });
    }

    const numericPrice = event.price !== null && event.price !== undefined ? Number(event.price) : null;
    if (!numericPrice || numericPrice <= 0) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'This event is free. Use the join endpoint instead.',
      });
    }

    const currency = (event.currency || 'ETB').toUpperCase();
    const { recipientPhone, recipientName } = this.resolveCommunityTelebirrTarget(event.community);
    const buyerPhone = this.normalizeEthiopianPhone(user.phone_number);
    const isSelfTransfer = Boolean(buyerPhone && recipientPhone && buyerPhone === recipientPhone);

    return {
      eventId: event.id,
      eventTitle: event.title,
      amount: numericPrice,
      currency,
      supported: currency === 'ETB' && Boolean(recipientPhone),
      recipientPhone,
      recipientName,
      isSelfTransfer,
      receiptExampleHost: 'https://transactioninfo.ethiotelecom.et/receipt/',
      reason:
        currency !== 'ETB'
          ? 'Direct Telebirr transfer only supports ETB events.'
          : !recipientPhone
          ? 'Community owner has not configured an Ethiopian Telebirr phone number yet.'
          : null,
    };
  }

  /**
   * Verify a real-money Telebirr transfer directly against Ethio Telecom's official receipt page
   * (`https://transactioninfo.ethiotelecom.et/receipt/{id}`), preventing replays, underpayment,
   * and wrong-receiver fraud while allowing zero-fee student/P2P transfers without business KYC.
   */
  async verifyTelebirrDirectTransfer(
    eventId: string,
    userId: string,
    dto: VerifyTelebirrReceiptDto,
  ) {
    const [event, user] = await Promise.all([
      this.prisma.events.findFirst({
        where: { id: eventId, deleted_at: null },
        include: {
          location: {
            select: { place_name: true },
          },
          community: {
            include: {
              owner: {
                select: {
                  id: true,
                  username: true,
                  first_name: true,
                  last_name: true,
                  name: true,
                  phone_number: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.users.findFirst({
        where: { id: userId, deleted_at: null },
        select: {
          id: true,
          username: true,
          first_name: true,
          last_name: true,
          name: true,
          email: true,
          phone_number: true,
        },
      }),
    ]);

    if (!event) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    if (!user) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'User not found',
      });
    }

    if (event.approval_status !== 'approved') {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Cannot purchase tickets for an event that has not been approved',
      });
    }

    const roles = await this.getCommunityRole(event.community.id, event.community.creator_id, userId);
    if (event.community.is_private && !roles.isMember) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Membership required to join events in this private community',
      });
    }

    const ban = await this.prisma.event_bans.findUnique({
      where: {
        event_id_user_id: {
          event_id: eventId,
          user_id: userId,
        },
      },
    });
    if (ban) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'You are banned from participating in this event',
      });
    }

    const numericPrice = event.price !== null && event.price !== undefined ? Number(event.price) : null;
    const currency = (event.currency || 'ETB').toUpperCase();
    if (!numericPrice || numericPrice <= 0) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'This event is free. Use the join endpoint instead.',
      });
    }
    if (currency !== 'ETB') {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Direct Telebirr verification is only supported for ETB-priced events.',
      });
    }

    const existingPaid = await this.prisma.event_payments.findFirst({
      where: {
        event_id: eventId,
        user_id: userId,
        status: 'paid',
      },
      orderBy: { paid_at: 'desc' },
    });

    if (existingPaid) {
      const existingParticipant = await this.prisma.event_participants.findUnique({
        where: { event_id_user_id: { event_id: eventId, user_id: userId } },
      });
      if (!existingParticipant) {
        await this.prisma.event_participants.upsert({
          where: { event_id_user_id: { event_id: eventId, user_id: userId } },
          create: { event_id: eventId, user_id: userId },
          update: {},
        });
      }
      return {
        verified: true,
        alreadyVerified: true,
        eventId,
        qrToken: existingPaid.qr_token,
        payment: this.formatPayment(existingPaid, true),
      };
    }

    if (event.max_participants !== null) {
      const currentCount = await this.prisma.event_participants.count({
        where: { event_id: eventId },
      });
      if (currentCount >= event.max_participants) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Event is full',
        });
      }
    }

    const { recipientPhone, recipientName } = this.resolveCommunityTelebirrTarget(event.community);
    if (!recipientPhone) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Community owner must have an Ethiopian Telebirr phone number configured before verifying direct transfers.',
      });
    }

    const receiptId = extractTelebirrReceiptId(dto.receiptInput);
    if (!receiptId) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Could not find a valid Telebirr receipt ID or transactioninfo.ethiotelecom.et link in your input.',
      });
    }

    const txRef = `telebirr:${receiptId.toUpperCase()}`;

    const duplicateReceipt = await this.prisma.event_payments.findFirst({
      where: {
        OR: [
          { tx_ref: txRef },
          { provider: 'telebirr_direct', provider_ref: receiptId.toUpperCase() },
          { provider: 'telebirr_direct', provider_ref: receiptId },
        ],
      },
    });
    if (duplicateReceipt) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: 'This Telebirr receipt has already been used for another ticket.',
      });
    }

    const receiptUrl = buildTelebirrReceiptUrl(receiptId);
    let html: string;
    try {
      const response = await fetch(receiptUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; NexusEventVerifier/1.0)',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Ethio Telecom receipt portal returned HTTP ${response.status} for receipt ${receiptId}. Double-check the transaction ID.`,
        });
      }
      html = await response.text();
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      this.logger.error(`Telebirr receipt fetch error for ${receiptId}: ${err?.message || err}`);
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Could not reach Ethio Telecom receipt portal (transactioninfo.ethiotelecom.et). Check your local internet connection in Ethiopia and try again.',
      });
    }

    const parsed = parseTelebirrReceiptHtml(html, receiptId);
    if (!parsed) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `No valid Telebirr transaction found for receipt ID "${receiptId}". Check that you copied the full transaction number or receipt link.`,
      });
    }

    if (!/completed|success|succeeded/i.test(parsed.status)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `Telebirr receipt status is "${parsed.status || 'unknown'}", not Completed.`,
      });
    }

    if (parsed.settledAmount === null || parsed.settledAmount + 0.001 < numericPrice) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `Transferred amount (${parsed.settledAmount ?? 0} ETB) is less than the ticket price (${numericPrice} ETB).`,
      });
    }

    if (parsed.creditedAccountNo) {
      if (!matchesTelebirrPhone(parsed.creditedAccountNo, recipientPhone)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `This Telebirr transfer went to ${parsed.creditedAccountNo} (${parsed.creditedPartyName || 'another account'}), not the community owner's receiving number (${recipientPhone}).`,
        });
      }
    } else if (parsed.creditedPartyName) {
      const normalizedActual = parsed.creditedPartyName.toLowerCase().replace(/\s+/g, ' ').trim();
      const expectedTokens = recipientName
        .toLowerCase()
        .split(/\s+/)
        .filter((t: string) => t.length >= 2);
      const tokenMatches = expectedTokens.filter((t: string) => normalizedActual.includes(t));
      if (tokenMatches.length === 0) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Could not confirm receiver (${parsed.creditedPartyName}) matches community owner (${recipientName}).`,
        });
      }
    } else {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Ethio Telecom receipt did not include receiver account details to verify.',
      });
    }

    const paymentId = crypto.randomUUID();
    const canonicalReceiptNo = (
      isValidTelebirrReceiptCode(parsed.receiptNo) ? parsed.receiptNo : receiptId
    ).toUpperCase();
    const finalTxRef = `telebirr:${canonicalReceiptNo}`;
    const qrToken = this.generateQrToken({
      v: 1,
      pid: paymentId,
      eid: eventId,
      uid: userId,
      ref: finalTxRef,
    });
    const now = new Date();

    const createdPayment = await this.prisma.$transaction(async (tx) => {
      const dupCheck = await tx.event_payments.findFirst({
        where: { tx_ref: finalTxRef },
      });
      if (dupCheck) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: 'This Telebirr receipt has already been redeemed.',
        });
      }

      const created = await tx.event_payments.create({
        data: {
          id: paymentId,
          event_id: eventId,
          user_id: userId,
          tx_ref: finalTxRef,
          provider: 'telebirr_direct',
          provider_ref: canonicalReceiptNo,
          amount: numericPrice,
          currency: 'ETB',
          status: 'paid',
          qr_token: qrToken,
          paid_at: now,
          recipient_user_id: event.community.creator_id,
          owner_share_amount: numericPrice,
          platform_fee_amount: 0,
        },
      });

      await tx.event_participants.upsert({
        where: {
          event_id_user_id: {
            event_id: eventId,
            user_id: userId,
          },
        },
        create: {
          event_id: eventId,
          user_id: userId,
        },
        update: {},
      });

      return created;
    });

    const amountLabel = `${numericPrice} ETB`;
    const attendeeName =
      user.first_name || user.name || (user.username ? `@${user.username}` : 'Attendee');

    await this.notificationsService
      .createAndDispatchNotification({
        userId,
        type: 'event_payment',
        title: 'Telebirr Payment Verified',
        message: `Real Telebirr payment of ${amountLabel} for "${event.title}" verified (Ref: ${canonicalReceiptNo}). Your QR entry pass is ready!`,
        relatedEntityType: 'event',
        relatedEntityId: eventId,
        data: { slug: event.community.slug, txRef: finalTxRef },
      })
      .catch(() => null);

    if (user.phone_number && this.smsService) {
      await this.smsService
        .sendSms({
          to: user.phone_number,
          message: this.formatTicketSms({
            attendeeName,
            eventTitle: event.title,
            amountLabel,
            startsAt: event.starts_at,
            refCode: canonicalReceiptNo,
          }),
        })
        .catch(() => null);
    }

    await this.sendPaymentTicketEmail({
      toEmail: user.email,
      attendeeName,
      eventTitle: event.title,
      communityName: event.community?.name || 'Nexus Community',
      organizerName: recipientName,
      venueName: (event as any).location?.place_name || null,
      startsAt: event.starts_at,
      paidAt: createdPayment.paid_at,
      amountLabel,
      methodLabel: 'Telebirr',
      badgeText: 'PAID VIA TELEBIRR',
      txRef: finalTxRef,
      providerRef: canonicalReceiptNo,
      qrToken: createdPayment.qr_token,
    });

    if (event.community.creator_id !== userId) {
      await this.notificationsService
        .createAndDispatchNotification({
          userId: event.community.creator_id,
          type: 'event_payment',
          title: 'Telebirr Ticket Payment Received',
          message: `${attendeeName} transferred ${amountLabel} via Telebirr to your account for "${event.title}" (Receipt: ${canonicalReceiptNo}).`,
          relatedEntityType: 'event',
          relatedEntityId: eventId,
          data: { slug: event.community.slug, txRef: finalTxRef },
        })
        .catch(() => null);
    }

    return {
      verified: true,
      alreadyVerified: false,
      eventId,
      qrToken: createdPayment.qr_token,
      payment: this.formatPayment(createdPayment, true),
      receipt: {
        receiptNo: canonicalReceiptNo,
        settledAmount: parsed.settledAmount,
        creditedPartyName: parsed.creditedPartyName ?? null,
        creditedAccountNo: parsed.creditedAccountNo ?? null,
        paymentDate: parsed.paymentDate ?? null,
      },
    };
  }
}
