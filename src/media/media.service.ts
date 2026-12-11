import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Repository } from 'typeorm';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Actor } from '../actors/entities/actor.entity';
import { uploadsDir } from '../common/utils/uploads-dir';
import { Post } from '../posts/entities/post.entity';
import { Media } from './entities/media.entity';

const MAX_SIZE = 5 * 1024 * 1024;
const ALLOWED = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/avif', 'avif'],
]);

interface UploadedFile {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly uploadsDir = uploadsDir();
  private readonly supabase: SupabaseClient | null;
  private readonly bucket: string;

  constructor(
    @InjectRepository(Media)
    private readonly mediaRepository: Repository<Media>,
    @InjectRepository(Post)
    private readonly postsRepository: Repository<Post>,
    @InjectRepository(Actor)
    private readonly actorsRepository: Repository<Actor>,
  ) {
    mkdirSync(this.uploadsDir, { recursive: true });

    const url = this.normalizeSupabaseUrl(process.env.SUPABASE_URL);
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    this.bucket = process.env.SUPABASE_BUCKET?.trim() || 'media';

    if (url && key) {
      this.supabase = createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      this.logger.log(`Storage de imágenes: Supabase bucket "${this.bucket}"`);
    } else {
      this.supabase = null;
      this.logger.log('Storage de imágenes: disco local (uploads/)');
    }
  }

  list() {
    return this.mediaRepository.find({ order: { createdAt: 'DESC' } });
  }

  async upload(file: UploadedFile | undefined, alt: string) {
    if (!file) throw new BadRequestException('Falta el archivo');
    if (!alt?.trim()) {
      throw new BadRequestException(
        'El texto alternativo es obligatorio para accesibilidad',
      );
    }

    const extension = ALLOWED.get(file.mimetype);
    if (!extension) {
      throw new BadRequestException(
        'Formato no permitido. Usá JPG, PNG, WebP o AVIF',
      );
    }
    if (file.size > MAX_SIZE) {
      throw new BadRequestException('La imagen supera los 5 MB');
    }

    const filename = `${Date.now()}-${randomBytes(5).toString('hex')}.${extension}`;
    const path = this.supabase
      ? await this.uploadToSupabase(file, filename)
      : this.saveToDisk(file, filename);

    const media = this.mediaRepository.create({
      filename,
      originalName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      alt: alt.trim(),
      path,
      width: null,
      height: null,
    });

    return this.mediaRepository.save(media);
  }

  async remove(id: string) {
    const media = await this.mediaRepository.findOneBy({ id });
    if (!media) throw new NotFoundException('Imagen no encontrada');

    const [posts, actors] = await Promise.all([
      this.postsRepository.count({ where: { coverMediaId: id } }),
      this.actorsRepository.count({ where: { logoMediaId: id } }),
    ]);
    if (posts + actors > 0) {
      throw new BadRequestException(
        'La imagen está en uso por una novedad o institución',
      );
    }

    await this.deleteStoredFile(media);
    await this.mediaRepository.remove(media);
    return { ok: true };
  }

  private saveToDisk(file: UploadedFile, filename: string): string {
    writeFileSync(join(this.uploadsDir, filename), file.buffer);
    return `/uploads/${filename}`;
  }

  private async uploadToSupabase(
    file: UploadedFile,
    filename: string,
  ): Promise<string> {
    const objectPath = `uploads/${filename}`;
    const { error } = await this.supabase!.storage
      .from(this.bucket)
      .upload(objectPath, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });

    if (error) {
      this.logger.error(`Error subiendo a Supabase: ${error.message}`);
      throw new InternalServerErrorException(
        'No se pudo subir la imagen al almacenamiento',
      );
    }

    const { data } = this.supabase!.storage
      .from(this.bucket)
      .getPublicUrl(objectPath);
    return data.publicUrl;
  }

  private async deleteStoredFile(media: Media): Promise<void> {
    // Imagen en Supabase: la URL pública contiene /storage/v1/object/public/<bucket>/
    const marker = `/storage/v1/object/public/${this.bucket}/`;
    const markerIndex = media.path.indexOf(marker);

    if (this.supabase && markerIndex !== -1) {
      const objectPath = media.path.slice(markerIndex + marker.length);
      const { error } = await this.supabase.storage
        .from(this.bucket)
        .remove([objectPath]);
      if (error) {
        this.logger.warn(
          `No se pudo borrar ${objectPath} de Supabase: ${error.message}`,
        );
      }
      return;
    }

    // Imagen local legacy (/uploads/xxx)
    if (media.path.startsWith('/uploads/')) {
      const localPath = join(this.uploadsDir, media.filename);
      try {
        unlinkSync(localPath);
      } catch {
        // Si ya no existe en disco, no bloqueamos el borrado del registro.
      }
    }
  }

  private normalizeSupabaseUrl(value?: string): string {
    return (value ?? '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/$/, '');
  }
}
