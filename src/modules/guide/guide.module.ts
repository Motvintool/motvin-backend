import { Module } from '@nestjs/common';
import { InspirationsModule } from '../inspirations/inspirations.module';
import { GuideController } from './guide.controller';
import { GuideService } from './guide.service';

/** The search box and Motvin Buddy at /api/guide/* — answered beside the library, a small answer each. */
@Module({
  imports: [InspirationsModule],
  controllers: [GuideController],
  providers: [GuideService],
})
export class GuideModule {}
