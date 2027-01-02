import { Module } from '@nestjs/common';
import { GalleryController, MyGalleriesController } from './gallery.controller';
import { GalleryService } from './gallery.service';

@Module({
  controllers: [GalleryController, MyGalleriesController],
  providers: [GalleryService],
  exports: [GalleryService],
})
export class GalleryModule {}
