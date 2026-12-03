import { Module } from '@nestjs/common';
import { DbModule } from 'src/db/db.module';
import { JwtStrategy } from './strategies/jwt.strategy';

@Module({
  imports: [DbModule],
  providers: [JwtStrategy],
})
export class AuthModule {}
