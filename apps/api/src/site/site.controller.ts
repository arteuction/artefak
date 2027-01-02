import { Controller, Get, Header, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SiteService } from './site.service';

const HOUR = 'public, max-age=3600';

/** For search engines and link previews. The web server of the website passes their addresses on to here. */
@ApiTags('site')
@Controller('site')
export class SiteController {
  constructor(private readonly site: SiteService) {}

  @Get('robots.txt') @Header('content-type', 'text/plain; charset=utf-8') @Header('cache-control', HOUR)
  @ApiOperation({ summary: 'What search engines may read' })
  robots() { return this.site.robots(); }

  @Get('sitemap.xml') @Header('content-type', 'application/xml; charset=utf-8') @Header('cache-control', HOUR)
  @ApiOperation({ summary: 'List of the files with all public pages' })
  index() { return this.site.index(); }

  @Get('sitemaps/:file') @Header('content-type', 'application/xml; charset=utf-8') @Header('cache-control', HOUR)
  @ApiOperation({ summary: 'Addresses of public pages' })
  file(@Param('file') file: string) { return this.site.file(file); }

  @Get(['preview/:section/:key', 'preview/:section/:key/live']) @Header('content-type', 'text/html; charset=utf-8') @Header('cache-control', HOUR)
  @ApiOperation({ summary: 'A page for programs that show a link in a message or a post' })
  preview(@Param('section') section: string, @Param('key') key: string) { return this.site.preview(section, key); }
}
