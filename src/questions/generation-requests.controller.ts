import {
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { AdaptiveAccessService } from 'src/adaptive-assessment/adaptive-access.service';
import { idParam } from 'src/adaptive-assessment/adaptive-assessment.controller';
import { IsoTimesInterceptor } from 'src/adaptive-assessment/iso-times.interceptor';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { StaffGuard } from 'src/auth/staff.guard';
import { GenerationRequestsService } from './generation-requests.service';
import { QuestionsService } from './questions.service';

/**
 * The generation badge and the gaps page: how the caller's "Generate with
 * AI" request is going, and what to do about one that fell short.
 *
 * Staff only, and each caller sees their own requests and nobody else's.
 */
@ApiTags('Questions (generation requests)')
@ApiBearerAuth('JWT-auth')
@ApiQuery({
  name: 'orgId',
  required: false,
  type: Number,
  description: 'Super admin only: the organization to act in.',
})
@UseGuards(JwtAuthGuard, StaffGuard)
@UseInterceptors(IsoTimesInterceptor)
@Controller('questions/generation-requests')
export class GenerationRequestsController {
  constructor(
    private readonly access: AdaptiveAccessService,
    private readonly requests: GenerationRequestsService,
    private readonly questions: QuestionsService,
  ) {}

  @Get('current')
  @ApiOperation({
    summary:
      'The request the badge shows: my latest, unless I dismissed it. { request: null } when there is none.',
  })
  async current(@Req() req: object) {
    const caller = await this.access.staffCaller(req);
    return { request: await this.requests.current(caller) };
  }

  @Get(':id')
  @ApiOperation({
    summary: 'One request: asked for, generated, and exactly what is missing',
  })
  async detail(@Req() req: object, @Param('id') id: string) {
    const caller = await this.access.staffCaller(req);
    return this.requests.detail(idParam(id, 'id'), caller);
  }

  @Post(':id/dismiss')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Close the badge. Refused while the request is generating.',
  })
  async dismiss(@Req() req: object, @Param('id') id: string) {
    const caller = await this.access.staffCaller(req);
    return this.requests.dismiss(idParam(id, 'id'), caller);
  }

  @Post(':id/retry')
  @ApiOperation({
    summary: 'Run a failed request again, with the same counts and options',
  })
  async retry(@Req() req: object, @Param('id') id: string) {
    const caller = await this.access.staffCaller(req);
    return this.questions.retry(idParam(id, 'id'), caller);
  }

  @Post(':id/generate-remaining')
  @ApiOperation({
    summary: 'Generate exactly what the request left missing',
  })
  async generateRemaining(@Req() req: object, @Param('id') id: string) {
    const caller = await this.access.staffCaller(req);
    return this.questions.generateRemaining(idParam(id, 'id'), caller);
  }
}
