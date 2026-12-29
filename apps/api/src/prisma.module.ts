import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/**
 * The only provider of PrismaService. Each instance opens its own connection pool, so a module
 * that lists PrismaService in its own providers would add another pool and can exhaust MariaDB.
 */
@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
