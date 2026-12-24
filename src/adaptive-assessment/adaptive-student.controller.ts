import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
  UsePipes,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { userIdOf } from './adaptive-access.service';
import { idParam } from './adaptive-assessment.controller';
import { AttemptService } from './attempt.service';
import {
  SaveAnswerDto,
  SubmitAttemptDto,
  ViolationDto,
} from './dto/attempt.dto';
import { adaptiveValidationPipe } from './errors';
import { IsoTimesInterceptor } from './iso-times.interceptor';
import { ReportsService } from './reports.service';

/**
 * The student side of the redesigned adaptive assessment.
 *
 * Every route acts on the signed-in student's own attempt: the student is
 * always the token's, never a parameter, so there is no id to change to
 * reach someone else's. Nothing here returns a set id, a level, the Baseline
 * tag, or a correct answer before the attempt is submitted.
 */
@ApiTags('Adaptive Assessment (student)')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
@UseInterceptors(IsoTimesInterceptor)
@UsePipes(adaptiveValidationPipe())
@Controller('adaptive-assessment/student')
export class AdaptiveStudentController {
  constructor(
    private readonly attempts: AttemptService,
    private readonly reports: ReportsService,
  ) {}

  @Get('modules/:moduleId/assessment')
  @ApiOperation({
    summary:
      "The student's card for the module's assessment: scheduled, open, in progress, completed or ended.",
  })
  state(@Param('moduleId') moduleId: string, @Req() req) {
    return this.attempts.state(idParam(moduleId, 'moduleId'), userIdOf(req));
  }

  @Get('modules/:moduleId/grade')
  @ApiOperation({
    summary: "The student's grade in the module, and what it came from.",
  })
  grade(@Param('moduleId') moduleId: string, @Req() req) {
    return this.reports.studentGrade(
      idParam(moduleId, 'moduleId'),
      userIdOf(req),
    );
  }

  @Post('assessments/:id/start')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Start the attempt, or resume it: the questions, the answers saved so far and the seconds left.',
  })
  start(@Param('id') id: string, @Req() req) {
    return this.attempts.start(idParam(id, 'id'), userIdOf(req));
  }

  @Put('assessments/:id/answers/:questionId')
  @ApiOperation({ summary: '"Save & Next": store one answer.' })
  saveAnswer(
    @Param('id') id: string,
    @Param('questionId') questionId: string,
    @Body() dto: SaveAnswerDto,
    @Req() req,
  ) {
    return this.attempts.saveAnswer(
      idParam(id, 'id'),
      idParam(questionId, 'questionId'),
      dto.selectedOption ?? null,
      userIdOf(req),
    );
  }

  @Post('assessments/:id/violations')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Report a tab change or copy-paste. At the limit the attempt is submitted.',
  })
  violation(@Param('id') id: string, @Body() dto: ViolationDto, @Req() req) {
    return this.attempts.violation(idParam(id, 'id'), dto.type, userIdOf(req));
  }

  @Post('assessments/:id/submit')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Submit. Scored against the student's whole set; a second submit returns the recorded result.",
  })
  submit(@Param('id') id: string, @Body() dto: SubmitAttemptDto, @Req() req) {
    return this.attempts.submit(
      idParam(id, 'id'),
      dto?.answers ?? [],
      userIdOf(req),
    );
  }

  @Get('assessments/:id/result')
  @ApiOperation({
    summary: 'The result and every answer, once the attempt is submitted.',
  })
  result(@Param('id') id: string, @Req() req) {
    return this.attempts.result(idParam(id, 'id'), userIdOf(req));
  }

  @Get('assessments/:id/questions/:questionId/explanation')
  @ApiOperation({
    summary:
      "Why a question's correct option is right: after submitting, for a question of the student's own set. Written once per question and kept.",
  })
  explanation(
    @Param('id') id: string,
    @Param('questionId') questionId: string,
    @Req() req,
  ) {
    return this.attempts.explanation(
      idParam(id, 'id'),
      idParam(questionId, 'questionId'),
      userIdOf(req),
    );
  }
}
