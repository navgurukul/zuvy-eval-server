import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { StaffGuard } from 'src/auth/staff.guard';
import { resolveOrgId } from 'src/auth/resolve-org-id';
import { QuestionsService } from './questions.service';
import { QuestionsCrudService } from './questions.crud.service';
import { CreateQuestionDto } from './dto/create-question.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import { GenerateQuestionsDto } from './dto/generate-questions.dto';
import { ReplaceQuestionDto } from './dto/replace-question.dto';
import { generateQuestionsExample } from './swagger_examples/examples';

@ApiTags('Questions')
@ApiBearerAuth('JWT-auth')
@ApiQuery({
  name: 'orgId',
  required: false,
  type: Number,
  description:
    'Required for super admin (no orgId in token). Other roles use orgId from the JWT.',
})
@Controller('questions')
export class QuestionsController {
  constructor(
    private readonly questionsService: QuestionsService,
    private readonly questionsCrudService: QuestionsCrudService,
  ) {}

  @Post('generate')
  @UseGuards(JwtAuthGuard, StaffGuard)
  @ApiOperation({ summary: 'Enqueue background question generation jobs' })
  @ApiBody({
    type: GenerateQuestionsDto,
    examples: generateQuestionsExample,
  })
  async enqueueGeneration(
    @Req() req: Request & { user?: { sub?: string; orgId?: number | string } },
    @Body() payload: GenerateQuestionsDto,
  ) {
    const orgId = resolveOrgId(req);
    const requestedByUserId =
      req.user?.sub != null ? String(req.user.sub) : undefined;
    return this.questionsService.enqueueGeneration(
      payload,
      orgId,
      requestedByUserId,
    );
  }

  @Post()
  @UseGuards(JwtAuthGuard, StaffGuard)
  create(
    @Req() req: Request & { user?: { orgId?: number } },
    @Body() createQuestionDto: CreateQuestionDto,
  ) {
    return this.questionsCrudService.create(
      resolveOrgId(req),
      createQuestionDto,
    );
  }

  @Get('replace')
  @UseGuards(JwtAuthGuard, StaffGuard)
  @ApiOperation({
    summary:
      'Get replacement questions filtered by topic and difficulty (used by Review → Replace)',
  })
  @ApiQuery({
    name: 'topicName',
    required: true,
    type: String,
    example: 'HTML & CSS',
  })
  @ApiQuery({
    name: 'difficulty',
    required: true,
    type: String,
    example: 'easy',
  })
  @ApiQuery({
    name: 'questionSetId',
    required: true,
    type: Number,
    example: 253,
    description: 'Question set whose existing questions must be excluded',
  })
  @ApiQuery({
    name: 'excludeId',
    required: false,
    type: Number,
    example: 42,
    description: 'ID of the current question to exclude',
  })
  findReplacement(
    @Req() req: Request & { user?: { orgId?: number | string } },
    @Query('topicName') topicName: string,
    @Query('difficulty') difficulty: string,
    @Query('questionSetId') questionSetId: string,
    @Query('excludeId') excludeId?: string,
  ) {
    return this.questionsCrudService.findReplacements({
      orgId: resolveOrgId(req),
      topicName,
      difficulty,
      questionSetId: Number(questionSetId),
      excludeId: excludeId ? Number(excludeId) : undefined,
    });
  }

  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  @ApiQuery({ name: 'difficulty', required: false, type: String })
  @ApiQuery({ name: 'topicName', required: false, type: String })
  @UseGuards(JwtAuthGuard, StaffGuard)
  findAll(
    @Req()
    req: Request & { user?: { sub?: string; orgId?: number | string } },
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('difficulty') difficulty?: string,
    @Query('topicName') topicName?: string,
  ) {
    return this.questionsCrudService.findAll({
      orgId: resolveOrgId(req),
      page,
      limit,
      difficulty,
      topicName,
      userId: Number(req.user?.sub) || undefined,
    });
  }

  @Post('bulk-delete')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, StaffGuard)
  @ApiOperation({
    summary:
      'Delete the selected questions that nothing depends on, and report the ones kept because an assessment uses them',
  })
  @ApiBody({
    schema: { example: { ids: [11, 12, 13] } },
  })
  removeMany(
    @Req() req: Request & { user?: { orgId?: number | string } },
    @Body() body: { ids?: number[] },
  ) {
    return this.questionsCrudService.removeMany(
      resolveOrgId(req),
      body?.ids as number[],
    );
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, StaffGuard)
  findOne(
    @Req() req: Request & { user?: { orgId?: number | string } },
    @Param('id') id: string,
  ) {
    return this.questionsCrudService.findOne(resolveOrgId(req), Number(id));
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard, StaffGuard)
  @ApiOperation({
    summary: 'Update a question, its MCQ options, or the correct option',
  })
  @ApiParam({
    name: 'id',
    type: Number,
    description: 'Question ID',
    example: 1503,
  })
  @ApiBody({
    type: UpdateQuestionDto,
    examples: {
      correctAnswerOnly: {
        summary: 'Correct an AI-selected answer',
        value: { correctOption: 3 },
      },
      updateOptionsAndAnswer: {
        summary: 'Update MCQ options and correct answer',
        value: {
          options: {
            '1': 'Option A',
            '2': 'Option B',
            '3': 'Corrected option C',
            '4': 'Option D',
          },
          correctOption: 3,
        },
      },
    },
  })
  update(
    @Req() req: Request & { user?: { orgId?: number | string } },
    @Param('id') id: string,
    @Body() updateQuestionDto: UpdateQuestionDto,
  ) {
    return this.questionsCrudService.update(
      resolveOrgId(req),
      Number(id),
      updateQuestionDto,
    );
  }

  @Put(':oldQuestionId/replace')
  @UseGuards(JwtAuthGuard, StaffGuard)
  @ApiOperation({ summary: 'Replace a question in a question set' })
  @ApiParam({
    name: 'oldQuestionId',
    type: Number,
    description: 'ID of the existing question that will be replaced in the set',
    example: 1503,
  })
  @ApiBody({ type: ReplaceQuestionDto })
  replace(
    @Req() req: Request & { user?: { orgId?: number | string } },
    @Param('oldQuestionId') oldQuestionId: string,
    @Body() body: ReplaceQuestionDto,
  ) {
    if (!body) {
      throw new BadRequestException('Request body is required');
    }

    const { questionSetId, replacementQuestionId } = body;

    if (!Number.isInteger(questionSetId) || questionSetId <= 0) {
      throw new BadRequestException('questionSetId must be a positive integer');
    }
    if (
      !Number.isInteger(replacementQuestionId) ||
      replacementQuestionId <= 0
    ) {
      throw new BadRequestException(
        'replacementQuestionId must be a positive integer',
      );
    }

    return this.questionsCrudService.replaceInQuestionSet(
      Number(oldQuestionId),
      Number(questionSetId),
      Number(replacementQuestionId),
      resolveOrgId(req),
    );
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, StaffGuard)
  remove(
    @Req() req: Request & { user?: { orgId?: number | string } },
    @Param('id') id: string,
  ) {
    return this.questionsCrudService.remove(resolveOrgId(req), Number(id));
  }
}
