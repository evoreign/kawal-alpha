import { IsIn, IsString, Length } from 'class-validator';

export class CreateReportDto {
  @IsString()
  @Length(1, 80)
  title!: string;

  @IsIn(['pdf', 'csv'])
  format!: 'pdf' | 'csv';
}
