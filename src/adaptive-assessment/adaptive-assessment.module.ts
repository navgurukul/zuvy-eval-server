import { Module } from '@nestjs/common';
import { AuthModule } from 'src/auth/auth.module';
import { DbModule } from 'src/db/db.module';
import { AdaptiveAccessService } from './adaptive-access.service';
import { AdaptiveAssessmentController } from './adaptive-assessment.controller';
import { AdaptiveAssessmentService } from './adaptive-assessment.service';
import { AdaptiveStudentController } from './adaptive-student.controller';
import { AttemptService } from './attempt.service';
import { ModuleContentService } from './module-content.service';
import { PoolService } from './pool.service';
import { ReportsService } from './reports.service';

/**
 * The redesigned adaptive assessment, under /adaptive-assessment.
 *
 * It shares its tables with the earlier flow in src/ai-assessment, whose
 * routes are left as they were so the current frontend keeps working until
 * the new one replaces it.
 */
@Module({
  imports: [AuthModule, DbModule],
  controllers: [AdaptiveAssessmentController, AdaptiveStudentController],
  providers: [
    AdaptiveAccessService,
    AdaptiveAssessmentService,
    AttemptService,
    ModuleContentService,
    PoolService,
    ReportsService,
  ],
  exports: [PoolService, AdaptiveAccessService],
})
export class AdaptiveAssessmentModule {}
