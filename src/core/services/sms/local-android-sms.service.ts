/**
 * Local Android SMS Gateway Service — Free, zero-KYC Ethiopian SMS delivery via your Android SIM.
 * Uses open-source "SMS Gateway for Android" (https://sms-gate.app / capcom6/android-sms-gateway)
 * running in Local Server mode on the same Wi-Fi network as the backend.
 *
 * Config requirements:
 *   SMS_GATEWAY_URL  — Local server base URL shown in app, e.g. http://192.168.8.105:8080
 *   SMS_GATEWAY_USER — Username shown in the app's Local Server card
 *   SMS_GATEWAY_PASS — Password shown in the app's Local Server card
 */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ISmsService, SendSmsPayload, SendSmsResult } from './sms.interface';
import { cleanEnvValue, logDevSmsFallback } from './sms-dev-fallback.util';

@Injectable()
export class LocalAndroidSmsService implements ISmsService {
  private readonly logger = new Logger(LocalAndroidSmsService.name);
  private readonly gatewayUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly isNonProduction: boolean;

  constructor(private readonly configService: ConfigService) {
    this.gatewayUrl = cleanEnvValue(this.configService.get<string>('SMS_GATEWAY_URL')).replace(
      /\/+$/,
      '',
    );
    this.username = cleanEnvValue(this.configService.get<string>('SMS_GATEWAY_USER'));
    this.password = cleanEnvValue(this.configService.get<string>('SMS_GATEWAY_PASS'));
    const nodeEnv = (this.configService.get<string>('NODE_ENV') || 'development').toLowerCase();
    this.isNonProduction = nodeEnv !== 'production';

    if (this.gatewayUrl) {
      this.logger.log(
        `📱 [Local Android SMS Gateway] Configured at ${this.gatewayUrl} (user: ${this.username || 'none'})`,
      );
    }
  }

  async sendSms(payload: SendSmsPayload): Promise<SendSmsResult> {
    const recipient = payload.to.trim();
    if (!this.gatewayUrl || !this.username || !this.password) {
      if (this.isNonProduction) {
        logDevSmsFallback(this.logger, recipient, payload.message, 'SMS_GATEWAY_URL incomplete');
        return { success: true, messageId: `dev-local-${Date.now()}` };
      }
      return {
        success: false,
        error: 'Local Android SMS Gateway credentials are not fully configured',
      };
    }

    try {
      const endpoint = this.gatewayUrl.endsWith('/message')
        ? this.gatewayUrl
        : `${this.gatewayUrl}/message`;
      const basicAuth = Buffer.from(`${this.username}:${this.password}`, 'utf8').toString('base64');

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          textMessage: { text: payload.message },
          phoneNumbers: [recipient],
        }),
        signal: AbortSignal.timeout(8000),
      });

      const rawBody =
        typeof (response as any).text === 'function'
          ? await response.text().catch(() => '')
          : '';
      let data: any = null;
      if (rawBody) {
        try {
          data = JSON.parse(rawBody);
        } catch {
          data = null;
        }
      } else if (typeof (response as any).json === 'function') {
        data = await response.json().catch(() => null);
      }

      if (!response.ok) {
        const errorMsg =
          data?.message || data?.error || (rawBody && rawBody.trim()) || `HTTP ${response.status}`;
        this.logger.error(
          `❌ [Local Android SMS Gateway] Failed to ${recipient}: ${errorMsg}`,
        );
        if (this.isNonProduction) {
          logDevSmsFallback(this.logger, recipient, payload.message, 'Local SMS Gateway error');
        }
        return { success: false, error: errorMsg };
      }

      this.logger.log(`📱 [Local Android SMS Gateway] Dispatched SMS to ${recipient}`);
      return {
        success: true,
        messageId: data?.id || `local-sms-${Date.now()}`,
      };
    } catch (err: any) {
      this.logger.error(
        `❌ [Local Android SMS Gateway] Unreachable at ${this.gatewayUrl}: ${err?.message || err}`,
      );
      if (this.isNonProduction) {
        logDevSmsFallback(this.logger, recipient, payload.message, 'Phone gateway unreachable');
      }
      return {
        success: false,
        error: err?.message || 'Local Android SMS gateway unreachable',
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
