import { EnvConfig } from './env.schema';

export default () => ({
  port: parseInt(process.env.PORT || '3000', 10),
  environment: process.env.ENVIRONMENT || process.env.NODE_ENV || 'dev',
  database: {
    url: process.env.DATABASE_URL,
  },
  encryption: {
    secret: process.env.ENCRYPTION_SECRET || 'nexus-default-secret-dev',
  },
  bot: {
    webhookSecret: process.env.BOT_WEBHOOK_SECRET,
  },
  chapa: {
    secretKey: process.env.CHAPA_SECRET_KEY,
    webhookSecret: process.env.CHAPA_WEBHOOK_SECRET,
    baseUrl: process.env.CHAPA_BASE_URL || 'https://api.chapa.co',
    returnUrl: process.env.CHAPA_RETURN_URL,
    callbackUrl: process.env.CHAPA_CALLBACK_URL,
  },
  expo: {
    accessToken: process.env.EXPO_ACCESS_TOKEN,
  },
});
