/**
 * AfroMessage SMS Service — Ethiopian SMS Gateway Provider.
 * Works natively in Ethiopia with Ethio Telecom and Safaricom.
 * Requires NO credit card — can be funded with Telebirr / CBE Birr.
 *
 * Config requirements:
 *   AFROMESSAGE_TOKEN            — Bearer token from https://afromessage.com
 *   AFROMESSAGE_SENDER           — Optional approved sender name (defaults to AfroMessage)
 *   AFROMESSAGE_DEV_REDIRECT_TO  — Optional dev-only override to forward non-prod SMS to a verified test number
 */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ISmsService, SendSmsPayload, SendSmsResult } from './sms.interface';
import { cleanEnvValue, logDevSmsFallback } from './sms-dev-fallback.util';

@Injectable()
export class AfroMessageSmsService implements ISmsService {
  private readonly logger = new Logger(AfroMessageSmsService.name);
  private readonly token: string;
  private readonly senderName?: string;
  private readonly devRedirectTo?: string;
  private readonly isNonProduction: boolean;

  constructor(private readonly configService: ConfigService) {
    this.token = cleanEnvValue(this.configService.get<string>('AFROMESSAGE_TOKEN'));
    const rawSender = cleanEnvValue(this.configService.get<string>('AFROMESSAGE_SENDER'));
    this.senderName = rawSender || undefined;
    const nodeEnv = (this.configService.get<string>('NODE_ENV') || 'development').toLowerCase();
    this.isNonProduction = nodeEnv !== 'production';
    this.devRedirectTo = this.isNonProduction
      ? cleanEnvValue(this.configService.get<string>('AFROMESSAGE_DEV_REDIRECT_TO')) || undefined
      : undefined;

    if (!this.token) {
      this.logger.warn(
        '⚠️  AfroMessage token not configured. Set AFROMESSAGE_TOKEN in .env to send SMS in Ethiopia.',
      );
    } else if (this.devRedirectTo) {
      this.logger.log(
        `🧪 [AfroMessage SMS] Dev redirect active: non-prod SMS will route to ${this.devRedirectTo}`,
      );
    }
  }

  private logDevFallbackSms(intendedRecipient: string, message: string, reason: string) {
    if (!this.isNonProduction) return;
    logDevSmsFallback(this.logger, intendedRecipient, message, reason);
  }

  async sendSms(payload: SendSmsPayload): Promise<SendSmsResult> {
    const intendedRecipient = payload.to.trim();
    if (!this.token) {
      this.logDevFallbackSms(intendedRecipient, payload.message, 'No AFROMESSAGE_TOKEN');
      return {
        success: this.isNonProduction,
        error: this.isNonProduction ? undefined : 'AfroMessage token is not configured',
      };
    }

    const actualRecipient = this.devRedirectTo || intendedRecipient;
    const outboundMessage =
      this.devRedirectTo && this.devRedirectTo !== intendedRecipient
        ? `[DEV -> ${intendedRecipient}] ${payload.message}`
        : payload.message;

    try {
      const queryParts = [
        `to=${encodeURIComponent(actualRecipient)}`,
        `message=${encodeURIComponent(outboundMessage)}`,
      ];
      if (this.senderName) {
        queryParts.push(`sender=${encodeURIComponent(this.senderName)}`);
      }
      const requestUrl = `https://api.afromessage.com/api/send?${queryParts.join('&')}`;

      const response = await fetch(requestUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
      });

      let rawBody = '';
      let data: any = null;
      if (typeof (response as any).text === 'function') {
        rawBody = await response.text().catch(() => '');
        if (rawBody) {
          try {
            data = JSON.parse(rawBody);
          } catch {
            data = null;
          }
        }
      } else if (typeof (response as any).json === 'function') {
        data = await response.json().catch(() => null);
      }

      if (!response.ok || (data && data.acknowledge !== 'success')) {
        const errorMsg =
          (Array.isArray(data?.response?.errors) && data.response.errors.join(' | ')) ||
          data?.message ||
          data?.error ||
          (rawBody && rawBody.trim()) ||
          `HTTP ${response.status}`;
        this.logger.error(`❌ [AfroMessage SMS] Delivery failed to ${actualRecipient}: ${errorMsg}`);
        if (/401-8|suspended/i.test(errorMsg)) {
          this.logger.warn(
            '💡 AfroMessage reports your account is suspended (401-8). Reactivate/create a new token on https://app.afromessage.com, OR set SMS_GATEWAY_URL/USER/PASS in .env to send free real SMS from your own Android phone (https://sms-gate.app).',
          );
        }
        this.logDevFallbackSms(
          intendedRecipient,
          payload.message,
          'AfroMessage trial/send error',
        );
        return {
          success: false,
          error: errorMsg,
        };
      }

      const responseText = data ? JSON.stringify(data?.response ?? data) : rawBody;
      this.logger.log(
        `📱 [AfroMessage SMS] Sent to ${actualRecipient}` +
          (actualRecipient !== intendedRecipient ? ` (for ${intendedRecipient})` : '') +
          ` (status: ${data?.acknowledge || 'success'}, response: ${responseText || 'ok'})`,
      );
      if (/\*\*\*|<<\.\.\.>>/.test(responseText || '')) {
        this.logger.warn(
          '⚠️ AfroMessage masked the SMS body on delivery. Check your AfroMessage Sender ID / template approval or switch to Local Android SMS Gateway (SMS_GATEWAY_URL/USER/PASS in .env).',
        );
      }
      return {
        success: true,
        messageId: data?.response?.message_id || `afro-${Date.now()}`,
      };
    } catch (err: any) {
      this.logger.error(`AfroMessage network error: ${err.message}`, err.stack);
      this.logDevFallbackSms(intendedRecipient, payload.message, 'Network error');
      return {
        success: false,
        error: err.message,
      };
    }
  }

  async sendOtp(phoneNumber: string, code: string): Promise<SendSmsResult> {
    return this.sendSms({
      to: phoneNumber,
      message: `Your Nexus verification code is: ${code}. Do not share this code with anyone.`,
    });
  }
}
