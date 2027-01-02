import { Module } from '@nestjs/common';
import { Controller, Get, Header, NotFoundException, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArtLotController } from './art-lot.controller';
import { ArtLotService } from './art-lot.service';
import { qrSvg } from '../common/public-urls';

@ApiTags('lots')
@Controller('lots')
class LotsController {
  constructor(private readonly lots: ArtLotService) {}

  @Get(':artLot/qr')
  @Header('Content-Type', 'image/svg+xml')
  @ApiOperation({ summary: 'Get QR code for lot' })
  async qr(@Param('artLot') artLot: string) {
    const lot = await this.lots.getArtLot(artLot);
    if (lot.status !== 'active') throw new NotFoundException(`ArtLot "${artLot}" is not for sale`);
    // The site sells a lot on the page of its artwork. Laravel's code opens /lots/{id}, which does not exist.
    return qrSvg(`/artworks/${await this.lots.artworkSlug(lot.artwork_id)}`);
  }
}

@Module({
  controllers: [ArtLotController, LotsController],
  providers: [ArtLotService],
  exports: [ArtLotService],
})
export class ArtLotModule {}
