import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Injectable()
export class UsersService {
  constructor(private readonly dataSource: DataSource) {}

  searchByName(name: string) {
    return this.dataSource.query(`SELECT id, name FROM users WHERE name = '${name}'`);
  }

  findById(id: string) {
    return this.dataSource.query('SELECT id, name FROM users WHERE id = $1', [id]);
  }
}
