import { Module } from '@nestjs/common';
import { StudioDriveController } from './studio-drive.controller';
import { StudioDriveService } from './studio-drive.service';

/** Motvin Studio's Google Drive, connected once: the server keeps Google's refresh token (see StudioDriveService). */
@Module({
  controllers: [StudioDriveController],
  providers: [StudioDriveService],
})
export class StudioDriveModule {}
