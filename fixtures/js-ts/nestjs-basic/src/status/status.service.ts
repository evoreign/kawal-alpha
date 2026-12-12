import { Injectable } from '@nestjs/common';
import axios from 'axios';

@Injectable()
export class StatusService {
  async upstream() {
    const response = await axios.get('https://status.example.com/api/v2/status.json');
    return response.data;
  }
}
