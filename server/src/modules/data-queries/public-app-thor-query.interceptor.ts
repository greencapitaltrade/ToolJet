import { CallHandler, ExecutionContext, ForbiddenException, Injectable, NestInterceptor } from '@nestjs/common';
import type { App } from '@entities/app.entity';
import type { Request, Response } from 'express';
import { from, Observable, switchMap } from 'rxjs';
import { DataQueryRepository } from './repository';
import { PublicAppThorSessionService } from './public-app-thor-session';

@Injectable()
export class PublicAppThorQueryInterceptor implements NestInterceptor {
  constructor(
    private readonly sessions: PublicAppThorSessionService,
    private readonly queries: DataQueryRepository
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const req = http.getRequest<Request & { tj_app?: App }>();
    const id = req.params?.id;
    if (
      req.method !== 'POST' ||
      !/\/data-queries\/[^/]+\/run\/?$/i.test(req.path) ||
      !this.sessions.shouldInspect(id, req.tj_app)
    ) {
      return next.handle();
    }
    return from(this.queries.getOneById(id, { dataSource: true, appVersion: true })).pipe(
      switchMap((query) => {
        if (!query) throw new ForbiddenException();
        const config = this.sessions.queryConfig(req.tj_app, query);
        if (!config) return next.handle();
        return this.sessions.run(config, query, req.body?.resolvedOptions, req, http.getResponse<Response>());
      })
    );
  }
}
