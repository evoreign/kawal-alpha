import { exec } from 'node:child_process';

import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';

import { AuthGuard } from '../auth/auth.guard';
import { CreateReportDto } from './create-report.dto';

@Controller('reports')
export class ReportsController {
  @Get(':id')
  @UseGuards(AuthGuard)
  findOne(@Param('id', ParseIntPipe) id: number) {
    return { id };
  }

  @Post()
  @UseGuards(AuthGuard)
  create(@Body() dto: CreateReportDto) {
    return { title: dto.title, format: dto.format };
  }

  @Post('render')
  @UseGuards(AuthGuard)
  render(@Body('file') file: string) {
    exec(`wkhtmltopdf /reports/${file} /tmp/out.pdf`);
    return { queued: true };
  }

  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number) {
    return { deleted: id };
  }
}
