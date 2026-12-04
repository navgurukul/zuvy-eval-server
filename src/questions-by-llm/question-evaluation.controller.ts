import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  ParseIntPipe,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBody,
  ApiParam,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { QuestionsByLlmService } from './questions-by-llm.service';
import { CreateQuestionsByLlmDto } from './dto/create-questions-by-llm.dto';
import { UpdateQuestionsByLlmDto } from './dto/update-questions-by-llm.dto';
import { QuestionEvaluationService } from './question-evaluation.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { isStaff } from 'src/auth/staff.guard';
import { isOwnStudentId } from 'src/storage/storage.controller';

@ApiTags('questions-by-llm')
@Controller('questions-by-llm/evaluation')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
export class QuestionsEvaluationController {
  constructor(
    private readonly questionsByLlmService: QuestionsByLlmService,
    private readonly questionEvaluationsService: QuestionEvaluationService,
  ) {}

  //   @Get()
  //   @ApiOperation({ summary: 'Get all QuestionsByLlm evaluations' })
  //   @ApiResponse({
  //     status: 200,
  //     description: 'List retrieved',
  //     type: [CreateQuestionsByLlmDto],
  //   })
  //   findAll() {
  //     return this.questionsByLlmService.getAllLlmQuestions();
  //   }

  @Get(':studentId/:aiAssessmentId')
  @ApiOperation({ summary: 'Get one evaluation entry by studentId' })
  @ApiParam({
    name: 'studentId',
    type: 'number',
    description: 'Numeric id of the entry',
  })
  @ApiResponse({
    status: 200,
    description: 'Entry retrieved',
    type: CreateQuestionsByLlmDto,
  })
  @ApiResponse({ status: 404, description: 'Not found' })
  findOne(
    @Param('studentId') studentId: number,
    @Param('aiAssessmentId') aiAssessmentId: number,
    @Req() req: { user?: { sub?: unknown } },
  ) {
    // The id is taken from the path, so any student could read any other
    // student's answers and feedback by changing it.
    if (
      !isStaff(req.user) &&
      !isOwnStudentId(req.user?.sub, String(studentId))
    ) {
      throw new ForbiddenException('You can only read your own evaluation.');
    }
    return this.questionEvaluationsService.findOneByStudentId(
      studentId,
      aiAssessmentId,
    );
  }
}
