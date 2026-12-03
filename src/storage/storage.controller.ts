import {
  Controller,
  ForbiddenException,
  Get,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { isStaff } from 'src/auth/staff.guard';
import { StorageService } from './storage.service';

@Controller('storage')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
export class StorageController {
  constructor(private readonly storageService: StorageService) {}

  // @Post('audio')
  // uploadAudio(
  //   @Body('text') text: string,
  //   @Body('language') language: string,
  //   @Body('studentId') studentId: string,
  //   @Body('assessmentId') assessmentId: string,
  // ) {
  //   return this.storageService.uploadAudioToS3(text, language, studentId, assessmentId);
  // }

  /**
   * A student's audio feedback for one assessment.
   *
   * This had no guard, so anyone could fetch any student's recording by
   * trying ids. A student may now fetch only their own; staff may fetch any.
   */
  @Get('audio/:studentId/:assessmentId')
  getAudio(
    @Param('studentId') studentId: string,
    @Param('assessmentId') assessmentId: string,
    @Req() req: { user?: { sub?: unknown } },
  ) {
    if (!isStaff(req.user) && !isOwnStudentId(req.user?.sub, studentId)) {
      throw new ForbiddenException('You can only fetch your own audio.');
    }
    return this.storageService.getAudioUrl(studentId, assessmentId);
  }
}

/** Token subjects arrive as strings ("123"); the path may say "123" too. */
export function isOwnStudentId(sub: unknown, studentId: string): boolean {
  if (sub == null || studentId == null) return false;
  const a = String(sub).trim();
  return a !== '' && a === String(studentId).trim();
}
