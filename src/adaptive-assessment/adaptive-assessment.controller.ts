import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
  UsePipes,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { StaffGuard } from 'src/auth/staff.guard';
import { AdaptiveAccessService } from './adaptive-access.service';
import { AdaptiveAssessmentService } from './adaptive-assessment.service';
import {
  ChangeScheduleDto,
  CheckDistributionDto,
  CreateAssessmentDto,
  DeleteAssessmentDto,
  ProposeDistributionDto,
  PublishDto,
  SaveBlueprintDto,
  SettingsDto,
  UpdateDetailsDto,
} from './dto/adaptive.dto';
import { MAX_ID, adaptiveValidationPipe, fail } from './errors';
import { IsoTimesInterceptor } from './iso-times.interceptor';
import { ReportsService } from './reports.service';

/** A positive whole number from the path, or a 400 that names it. */
export function idParam(value: string, name: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || id > MAX_ID) {
    throw fail(
      400,
      'VALIDATION_FAILED',
      `${name} must be a positive integer.`,
      {
        fields: [name],
      },
    );
  }
  return id;
}

/**
 * The staff side of the redesigned adaptive assessment: the six-step wizard,
 * publishing, the module's list, deleting, and the reports.
 *
 * Every route needs a staff role, and each starts by working out the org the
 * caller acts in (see AdaptiveAccessService). A super admin, whose token has
 * no org, names it with ?orgId=.
 */
@ApiTags('Adaptive Assessment (staff)')
@ApiBearerAuth('JWT-auth')
@ApiQuery({
  name: 'orgId',
  required: false,
  type: Number,
  description: 'Super admin only: the organization to act in.',
})
@UseGuards(JwtAuthGuard, StaffGuard)
@UseInterceptors(IsoTimesInterceptor)
@UsePipes(adaptiveValidationPipe())
@Controller('adaptive-assessment')
export class AdaptiveAssessmentController {
  constructor(
    private readonly service: AdaptiveAssessmentService,
    private readonly reports: ReportsService,
    private readonly access: AdaptiveAccessService,
  ) {}

  // ─── A module ────────────────────────────────────────────────────────

  @Get('modules/:moduleId/eligibility')
  @ApiOperation({
    summary:
      'Whether an adaptive assessment can be created in the module, and whether a new one would be its Baseline.',
  })
  async eligibility(@Param('moduleId') moduleId: string, @Req() req) {
    return this.service.eligibility(
      idParam(moduleId, 'moduleId'),
      await this.access.staffCaller(req),
    );
  }

  @Get('modules/:moduleId/assessments')
  @ApiOperation({
    summary:
      "The module's adaptive assessments, newest first, with the one students see.",
  })
  async list(@Param('moduleId') moduleId: string, @Req() req) {
    return this.service.list(
      idParam(moduleId, 'moduleId'),
      await this.access.staffCaller(req),
    );
  }

  @Get('modules/:moduleId/graded-chapters')
  @ApiOperation({
    summary:
      "The module's graded chapters with the default level signal: the latest three, weighted 50 / 30 / 20.",
  })
  async gradedChapters(@Param('moduleId') moduleId: string, @Req() req) {
    return this.service.gradedChapters(
      idParam(moduleId, 'moduleId'),
      await this.access.staffCaller(req),
    );
  }

  @Get('modules/:moduleId/grades')
  @ApiOperation({
    summary: "Every student's grade in the module, and what it came from.",
  })
  async moduleGrades(@Param('moduleId') moduleId: string, @Req() req) {
    return this.reports.moduleGrades(
      idParam(moduleId, 'moduleId'),
      await this.access.staffCaller(req),
    );
  }

  // ─── The wizard ──────────────────────────────────────────────────────

  @Post('assessments')
  @ApiOperation({
    summary:
      'Step 1: create a draft. Always a new assessment; the first in a module is its Baseline.',
  })
  async create(@Body() dto: CreateAssessmentDto, @Req() req) {
    return this.service.create(dto, await this.access.staffCaller(req));
  }

  @Get('assessments/:id')
  @ApiOperation({ summary: 'One assessment, with everything its pages show.' })
  async get(@Param('id') id: string, @Req() req) {
    return this.service.get(
      idParam(id, 'id'),
      await this.access.staffCaller(req),
    );
  }

  @Patch('assessments/:id/details')
  @ApiOperation({
    summary: 'Step 1: name, objective, expected outcome, questions per set.',
  })
  async updateDetails(
    @Param('id') id: string,
    @Body() dto: UpdateDetailsDto,
    @Req() req,
  ) {
    return this.service.updateDetails(
      idParam(id, 'id'),
      dto,
      await this.access.staffCaller(req),
    );
  }

  @Post('assessments/:id/distribution/propose')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Step 2, "Reset to proposed": a table for the chosen topics.',
  })
  async proposeDistribution(
    @Param('id') id: string,
    @Body() dto: ProposeDistributionDto,
    @Req() req,
  ) {
    return this.service.proposeDistribution(
      idParam(id, 'id'),
      dto,
      await this.access.staffCaller(req),
    );
  }

  @Post('assessments/:id/distribution/check')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Step 2: needs, has and short for a table, without saving it.',
  })
  async checkDistribution(
    @Param('id') id: string,
    @Body() dto: CheckDistributionDto,
    @Req() req,
  ) {
    return this.service.checkDistribution(
      idParam(id, 'id'),
      dto,
      await this.access.staffCaller(req),
    );
  }

  @Put('assessments/:id/blueprint')
  @ApiOperation({
    summary:
      'Step 2: save the table and the level signal. A short table is saved; an invalid level signal is refused.',
  })
  async saveBlueprint(
    @Param('id') id: string,
    @Body() dto: SaveBlueprintDto,
    @Req() req,
  ) {
    return this.service.saveBlueprint(
      idParam(id, 'id'),
      dto,
      await this.access.staffCaller(req),
    );
  }

  @Post('assessments/:id/build-pool')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Step 3, "Generate Assessment": build the sets. 409 POOL_SHORT with the shortage when the bank is short.',
  })
  async buildPool(@Param('id') id: string, @Req() req) {
    return this.service.buildPool(
      idParam(id, 'id'),
      await this.access.staffCaller(req),
    );
  }

  @Get('assessments/:id/sets')
  @ApiOperation({
    summary: 'Step 4: the sets for review, with each correct answer.',
  })
  async sets(@Param('id') id: string, @Req() req) {
    return this.service.sets(
      idParam(id, 'id'),
      await this.access.staffCaller(req),
    );
  }

  @Patch('assessments/:id/settings')
  @ApiOperation({
    summary: 'Step 5: pass mark, time limit and proctoring.',
  })
  async updateSettings(
    @Param('id') id: string,
    @Body() dto: SettingsDto,
    @Req() req,
  ) {
    return this.service.updateSettings(
      idParam(id, 'id'),
      dto,
      await this.access.staffCaller(req),
    );
  }

  @Post('assessments/:id/publish')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Step 6: publish now, schedule (start and end required), or save as a draft.',
  })
  async publish(@Param('id') id: string, @Body() dto: PublishDto, @Req() req) {
    return this.service.publish(
      idParam(id, 'id'),
      dto,
      await this.access.staffCaller(req),
    );
  }

  @Patch('assessments/:id/schedule')
  @ApiOperation({
    summary: 'Change the schedule of an assessment that has not gone live.',
  })
  async changeSchedule(
    @Param('id') id: string,
    @Body() dto: ChangeScheduleDto,
    @Req() req,
  ) {
    return this.service.changeSchedule(
      idParam(id, 'id'),
      dto,
      await this.access.staffCaller(req),
    );
  }

  @Post('assessments/:id/end')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'End a live assessment now. Attempts in progress are scored from what was saved.',
  })
  async endNow(@Param('id') id: string, @Req() req) {
    return this.service.endNow(
      idParam(id, 'id'),
      await this.access.staffCaller(req),
    );
  }

  @Delete('assessments/:id')
  @ApiOperation({
    summary:
      'Delete an assessment. Attempts and grades are kept. Needs { "confirm": true }.',
  })
  async remove(
    @Param('id') id: string,
    @Body() dto: DeleteAssessmentDto,
    @Req() req,
  ) {
    return this.service.remove(
      idParam(id, 'id'),
      dto ?? {},
      await this.access.staffCaller(req),
    );
  }

  // ─── Reports ─────────────────────────────────────────────────────────

  @Get('assessments/:id/submissions')
  @ApiOperation({
    summary: 'Every student of the bootcamp with their attempt, if any.',
  })
  async submissions(@Param('id') id: string, @Req() req) {
    return this.reports.submissions(
      idParam(id, 'id'),
      await this.access.staffCaller(req),
    );
  }

  @Get('assessments/:id/submissions/:studentId')
  @ApiOperation({
    summary: "One student's attempt, with the proctoring log.",
  })
  async submission(
    @Param('id') id: string,
    @Param('studentId') studentId: string,
    @Req() req,
  ) {
    return this.reports.submission(
      idParam(id, 'id'),
      idParam(studentId, 'studentId'),
      await this.access.staffCaller(req),
    );
  }
}
