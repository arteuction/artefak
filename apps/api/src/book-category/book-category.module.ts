import { Module } from '@nestjs/common';
import { BookCategoryAdminController, BookCategoryController } from './book-category.controller';
import { BookCategoryService } from './book-category.service';

@Module({
  controllers: [BookCategoryController, BookCategoryAdminController],
  providers: [BookCategoryService],
})
export class BookCategoryModule {}
