import { Module } from '@nestjs/common';
import { BookAuthorsController, BookFilesController, LibraryStaffController } from './book-content.controllers';
import { BookContentService } from './book-content.service';
import { LibraryController } from './library.controller';
import { LibraryService } from './library.service';
import { MyBooksController } from './my-books.controller';

@Module({
  controllers: [LibraryController, MyBooksController, BookAuthorsController, BookFilesController, LibraryStaffController],
  providers: [LibraryService, BookContentService],
})
export class LibraryModule {}
