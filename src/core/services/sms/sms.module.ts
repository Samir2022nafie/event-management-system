/**
 * SMS Module — Factory-based provider selection.
 * Priority:
 *   1. Local Android SMS Gateway (https://sms-gate.app over local Wi-Fi, free, any number)
 *   2. AfroMessage Cloud SMS Gateway (AFROMESSAGE_TOKEN)
 *   3. ConsoleSmsService (dev fallback)
 */
import { Module, Global } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SMS_SERVICE } from './sms.interface';
import { AfroMessageSmsService } from './afromessage-sms.service';
import { LocalAndroidSmsService } from './local-android-sms.service';
import { ConsoleSmsService } from './console-sms.service';
import { cleanEnvValue } from './sms-dev-fallback.util';

@Global()
@Module({
  providers: [
    {
      provide: SMS_SERVICE,
      useFactory: (configService: ConfigService) => {
        // 1. Free Local Android SIM Gateway over Wi-Fi (if configured)
        const gatewayUrl = cleanEnvValue(configService.get<string>('SMS_GATEWAY_URL'));
        const gatewayUser = cleanEnvValue(configService.get<string>('SMS_GATEWAY_USER'));
        const gatewayPass = cleanEnvValue(configService.get<string>('SMS_GATEWAY_PASS'));
        if (gatewayUrl && gatewayUser && gatewayPass) {
          return new LocalAndroidSmsService(configService);
        }

        // 2. Ethiopian Cloud SMS (AfroMessage — Telebirr / CBE Birr, no credit card)
        const afroToken = cleanEnvValue(configService.get<string>('AFROMESSAGE_TOKEN'));
        if (afroToken.length > 0) {
          return new AfroMessageSmsService(configService);
        }

        // 3. Local Development Fallback (Terminal logger + Dev OTP)
        return new ConsoleSmsService();
      },
      inject: [ConfigService],
    },
  ],
  exports: [SMS_SERVICE],
})
export class SmsModule {}
