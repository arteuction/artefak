/** Routes for the content of the library: authors, files, access, review moderation, and the admin's books. */
import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PerMinute } from '../common/rate-limit';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { BookContentService } from './book-content.service';
import { LibraryService } from './library.service';

type Json = Record<string, any>;

@ApiTags('books')
@Controller('books')
export class BookAuthorsController {
  constructor(private readonly content: BookContentService) {}

  @Get(':book/authors') @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'List book authors' })
  index(@Param('book') book: string, @CurrentUser() user: AuthenticatedUser | null) { return this.content.authors(book, user); }

  @Post(':book/authors') @HttpCode(201) @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Add book author with a share of the author pool' })
  @PerMinute(20)
  store(@Param('book') book: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Json) { return this.content.addAuthor(book, user, body); }

  @Patch(':book/authors/:bookAuthor') @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Update book author' })
  update(@Param('book') book: string, @Param('bookAuthor', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser, @Body() body: Json) {
    return this.content.updateAuthor(book, id, user, body);
  }

  @Delete(':book/authors/:bookAuthor') @HttpCode(204) @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove book author' })
  destroy(@Param('book') book: string, @Param('bookAuthor', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.content.removeAuthor(book, id, user);
  }
}

@ApiTags('books')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class BookFilesController {
  constructor(private readonly content: BookContentService) {}

  @Get('books/:book/files')
  @ApiOperation({ summary: 'List book files (owner or staff)' })
  index(@Param('book') book: string, @CurrentUser() user: AuthenticatedUser) { return this.content.files(book, user); }

  /** In Laravel a separate route registers any storage path without a check. Here both start an upload. */
  @Post(['books/:book/files/upload-intent', 'books/:book/files']) @HttpCode(201)
  @ApiOperation({ summary: 'Get a URL to upload a book file' })
  uploadIntent(@Param('book') book: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Json) { return this.content.uploadIntent(book, user, body); }

  @Post('book-files/:bookFile/complete') @HttpCode(200)
  @ApiOperation({ summary: 'Check the uploaded file and publish it' })
  complete(@Param('bookFile', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) { return this.content.completeUpload(id, user); }

  @Patch('books/:book/files/:bookFile')
  @ApiOperation({ summary: 'Reject a book file' })
  update(@Param('book') book: string, @Param('bookFile', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser, @Body() body: Json) {
    return this.content.updateFile(book, id, user, body);
  }

  @Delete('books/:book/files/:bookFile') @HttpCode(204)
  @ApiOperation({ summary: 'Delete a book file that is not published' })
  destroy(@Param('book') book: string, @Param('bookFile', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.content.deleteFile(book, id, user);
  }
}

@ApiTags('books')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller()
export class LibraryStaffController {
  constructor(private readonly library: LibraryService, private readonly content: BookContentService) {}

  @Delete('book-entitlements/:bookEntitlement') @HttpCode(200) @Roles('admin', 'operator')
  @ApiOperation({ summary: 'Revoke access to a book' })
  revoke(@Param('bookEntitlement', ParseIntPipe) id: number) { return this.library.revokeAccess(id); }

  @Get('books/:book/reviews/pending') @Roles('admin', 'operator', 'curator')
  @ApiOperation({ summary: 'List reviews that wait for approval' })
  pending(@Param('book') book: string, @Query('page') page?: string) { return this.library.pendingReviews(book, Number(page) || 1); }

  @Patch('books/:book/reviews/:review/approve') @Roles('admin', 'operator', 'curator')
  @ApiOperation({ summary: 'Approve a review' })
  approve(@Param('book') book: string, @Param('review', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.library.approveReview(book, id, user.id);
  }

  @Delete('books/:book/reviews/:review') @HttpCode(200)
  @ApiOperation({ summary: 'Remove a review (moderators, or its author before approval)' })
  removeReview(@Param('book') book: string, @Param('review', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.library.deleteReview(book, id, user);
  }

  @Post('admin/books') @HttpCode(201) @Roles('admin', 'operator')
  @ApiOperation({ summary: 'Create a draft book for a user' })
  createBook(@Body() body: Json) { return this.content.createBook(body); }

  @Patch('admin/books/:book') @Roles('admin', 'operator')
  @ApiOperation({ summary: 'Update a book' })
  updateBook(@Param('book') book: string, @Body() body: Json) { return this.content.updateBook(book, body); }
}
