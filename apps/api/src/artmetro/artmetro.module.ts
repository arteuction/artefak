import { Module } from '@nestjs/common';
import { ArtmetroController } from './artmetro.controller';
import { ArtmetroService } from './artmetro.service';

@Module({ controllers: [ArtmetroController], providers: [ArtmetroService] })
export class ArtmetroModule {}
