import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, DefaultValuePipe, ParseIntPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { BookCategoryService } from './book-category.service';

@ApiTags('book-categories')
@Controller('book-categories')
export class BookCategoryController {
  constructor(private readonly bookCategoryService: BookCategoryService) {}

  @Get()
  @ApiOperation({ summary: 'List book categories' })
  list() { return this.bookCategoryService.listCategories(); }

  @Get(':category')
  @ApiOperation({ summary: 'Get book category by ID or slug' })
  show(@Param('category') id: string) {
    return this.bookCategoryService.getCategory(id);
  }

  @Get(':category/books')
  @ApiOperation({ summary: 'List books in a category' })
  books(
    @Param('category') id: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.bookCategoryService.getCategoryBooks(id, page, perPage);
  }
}

@ApiTags('book-categories')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin', 'operator')
@Controller('admin/book-categories')
export class BookCategoryAdminController {
  constructor(private readonly categories: BookCategoryService) {}

  @Post() @HttpCode(201) @ApiOperation({ summary: 'Create book category' })
  store(@Body() body: Record<string, any>) { return this.categories.create(body); }

  @Patch(':category') @ApiOperation({ summary: 'Update book category' })
  update(@Param('category') category: string, @Body() body: Record<string, any>) { return this.categories.update(category, body); }

  @Delete(':category') @HttpCode(200) @ApiOperation({ summary: 'Hide book category' })
  destroy(@Param('category') category: string) { return this.categories.deactivate(category); }
}
