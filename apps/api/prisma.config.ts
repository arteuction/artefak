import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Prisma 7: the CLI (migrate, db pull) reads the connection URL from here.
// The application connects through the driver adapter in prisma.service.ts.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
