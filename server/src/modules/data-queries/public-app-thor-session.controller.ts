import { Body, Controller, Delete, Get, Header, Param, Post, Put, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { PublicAppThorSessionService } from './public-app-thor-session';

@Controller('public-app-sessions/:appId')
export class PublicAppThorSessionController {
  constructor(private readonly sessions: PublicAppThorSessionService) {}

  @Post('otp')
  @Header('Cache-Control', 'no-store')
  start(
    @Param('appId') appId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown
  ) {
    return this.sessions.start(appId, req, res, body);
  }

  @Put('otp')
  @Header('Cache-Control', 'no-store')
  verify(
    @Param('appId') appId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown
  ) {
    return this.sessions.verify(appId, req, res, body);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  status(@Param('appId') appId: string, @Req() req: Request) {
    return this.sessions.status(appId, req);
  }

  @Post('status')
  @Header('Cache-Control', 'no-store')
  statusForContext(@Param('appId') appId: string, @Req() req: Request, @Body('context') context: unknown) {
    return this.sessions.status(appId, req, context ?? null);
  }

  @Delete()
  @Header('Cache-Control', 'no-store')
  clear(@Param('appId') appId: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.sessions.clear(appId, req, res);
  }
}
