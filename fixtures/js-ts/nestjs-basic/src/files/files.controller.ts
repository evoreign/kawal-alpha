import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { BadRequestException, Controller, Get, Param, UseGuards } from '@nestjs/common';

import { AuthGuard } from '../auth/auth.guard';

const STORAGE = '/srv/storage';

@Controller('files')
@UseGuards(AuthGuard)
export class FilesController {
  @Get('raw/:name')
  raw(@Param('name') name: string) {
    return readFile(join(STORAGE, name), 'utf8');
  }

  @Get(':name')
  read(@Param('name') name: string) {
    const target = resolve(STORAGE, basename(name));
    if (!target.startsWith(`${STORAGE}/`)) {
      throw new BadRequestException();
    }
    return readFile(target, 'utf8');
  }
}
