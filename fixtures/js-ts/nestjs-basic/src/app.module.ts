import { Module } from '@nestjs/common';

import { FilesController } from './files/files.controller';
import { ReportsController } from './reports/reports.controller';
import { StatusService } from './status/status.service';
import { UsersController } from './users/users.controller';
import { UsersService } from './users/users.service';

@Module({
  controllers: [UsersController, ReportsController, FilesController],
  providers: [UsersService, StatusService],
})
export class AppModule {}
