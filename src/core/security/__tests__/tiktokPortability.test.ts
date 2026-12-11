import { tiktokAuthorizationSchema, tiktokVideosSchema } from '../schemas';

describe('TikTok portability responses', () => {
  it('accepts only official TikTok authorization URLs', () => {
    expect(
      tiktokAuthorizationSchema.safeParse({
        authorizationUrl: 'https://www.tiktok.com/v2/auth/authorize/?state=opaque',
      }).success,
    ).toBe(true);
    expect(
      tiktokAuthorizationSchema.safeParse({
        authorizationUrl: 'https://evil.example/authorize',
      }).success,
    ).toBe(false);
  });

  it('accepts only HTTPS TikTok CDN video links', () => {
    const video = {
      id: 'tiktok-video-1',
      title: 'My video',
      createdAt: null,
      downloadUrl: 'https://v16-webapp-prime.tiktok.com/video/1?sig=temporary',
      grant: 'signed-grant',
    };
    expect(tiktokVideosSchema.safeParse({ videos: [video] }).success).toBe(true);
    expect(
      tiktokVideosSchema.safeParse({
        videos: [{ ...video, downloadUrl: 'https://evil.example/video.mp4' }],
      }).success,
    ).toBe(false);
    expect(
      tiktokVideosSchema.safeParse({
        videos: [{ ...video, downloadUrl: 'http://v16-webapp-prime.tiktok.com/video/1' }],
      }).success,
    ).toBe(false);
  });
});
