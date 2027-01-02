/** Who may call the library's content routes, and what they call. */
import { Test } from '@nestjs/testing';
import { NestFastifyApplication, FastifyAdapter } from '@nestjs/platform-fastify';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { BookCategoryAdminController } from '../book-category/book-category.controller';
import { BookCategoryService } from '../book-category/book-category.service';
import { BookAuthorsController, BookFilesController, LibraryStaffController } from './book-content.controllers';
import { BookContentService } from './book-content.service';
import { LibraryService } from './library.service';

let role = 'admin';
const guard = { canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = { id: 7, role }; return true; } };
/** Answers any method with its name and arguments. */
const recorder = new Proxy({}, {
  get: (_target, name) => (typeof name !== 'string' || name === 'then' || name.startsWith('on') || name.startsWith('before'))
    ? undefined : (...args: unknown[]) => ({ method: name, args }),
});
const staff = ['admin', 'operator']; const moderators = [...staff, 'curator']; const everyone = [...moderators, 'buyer'];

describe('Library content routes', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [BookAuthorsController, BookFilesController, LibraryStaffController, BookCategoryAdminController],
      providers: [BookContentService, LibraryService, BookCategoryService].map((provide) => ({ provide, useValue: recorder })),
    }).overrideGuard(JwtAuthGuard).useValue(guard).overrideGuard(OptionalJwtAuthGuard).useValue(guard).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => { await app.close(); });

  it.each([
    ['GET', '/books/b/authors', 'authors', 200, everyone],
    ['POST', '/books/b/authors', 'addAuthor', 201, everyone],
    ['PATCH', '/books/b/authors/1', 'updateAuthor', 200, everyone],
    ['GET', '/books/b/files', 'files', 200, everyone],
    ['POST', '/books/b/files', 'uploadIntent', 201, everyone],
    ['POST', '/books/b/files/upload-intent', 'uploadIntent', 201, everyone],
    ['POST', '/book-files/1/complete', 'completeUpload', 200, everyone],
    ['PATCH', '/books/b/files/1', 'updateFile', 200, everyone],
    ['DELETE', '/books/b/reviews/1', 'deleteReview', 200, everyone],
    ['GET', '/books/b/reviews/pending', 'pendingReviews', 200, moderators],
    ['PATCH', '/books/b/reviews/1/approve', 'approveReview', 200, moderators],
    ['DELETE', '/book-entitlements/1', 'revokeAccess', 200, staff],
    ['POST', '/admin/books', 'createBook', 201, staff],
    ['PATCH', '/admin/books/1', 'updateBook', 200, staff],
    ['POST', '/admin/book-categories', 'create', 201, staff],
    ['PATCH', '/admin/book-categories/1', 'update', 200, staff],
    ['DELETE', '/admin/book-categories/1', 'deactivate', 200, staff],
  ] as const)('%s %s calls %s', async (method, url, name, status, roles) => {
    for (role of everyone) {
      const res = await app.inject({ method, url, payload: method === 'POST' || method === 'PATCH' ? { a: 1 } : undefined });
      expect([role, res.statusCode]).toEqual([role, (roles as readonly string[]).includes(role) ? status : 403]);
      if (res.statusCode === status) expect(res.json().method).toBe(name);
    }
  });

  it.each(['/books/b/authors/1', '/books/b/files/1'])('DELETE %s answers 204', async (url) => {
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(204);
  });
});
