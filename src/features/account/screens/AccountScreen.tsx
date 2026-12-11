import { useCallback, useState } from 'react';
import { Linking, TextInput, View } from 'react-native';
import { useFocusEffect } from 'expo-router';

import { toAppError, userMessage } from '@/core/api/errors';
import {
  getLatestTikTokExportStatus,
  getTikTokConnection,
  getTikTokExportVideos,
  requestTikTokExport,
  startTikTokAuthorization,
} from '@/core/api/tiktokPortability';
import type {
  TikTokConnectionInfo,
  TikTokExportStatus,
  TikTokExportVideo,
} from '@/core/api/tiktokPortability';
import { env } from '@/core/config/env';
import { useAccountStore } from '@/features/account/account.store';
import { useStartDownload } from '@/features/downloads/hooks/useStartDownload';
import { PermissionGate } from '@/features/downloads/components/PermissionGate';
import { Button, Card, Header, Screen, Text } from '@/shared/components';
import { useTheme } from '@/shared/theme';

export function AccountScreen() {
  const account = useAccountStore();
  const { colors } = useTheme();
  const { start, gateProps } = useStartDownload();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [tiktokConnection, setTiktokConnection] = useState<TikTokConnectionInfo | null>(null);
  const [exportStatus, setExportStatus] = useState<TikTokExportStatus | null>(null);
  const [tiktokVideos, setTiktokVideos] = useState<TikTokExportVideo[]>([]);
  const [tiktokBusy, setTiktokBusy] = useState(false);
  const [tiktokError, setTiktokError] = useState<string | null>(null);
  const configured = env.provider === 'real' && Boolean(env.resolverUrl);
  const busy = account.status === 'loading';

  const login = () => {
    void account.login(email.trim(), password);
  };

  const loadTikTok = useCallback(async () => {
    try {
      const [connection, status] = await Promise.all([
        getTikTokConnection(),
        getLatestTikTokExportStatus(),
      ]);
      setTiktokConnection(connection);
      setExportStatus(status);
      if (status.requestId && status.status === 'downloading') {
        setTiktokVideos(await getTikTokExportVideos(status.requestId));
      } else {
        setTiktokVideos([]);
      }
      setTiktokError(null);
    } catch (error) {
      setTiktokError(userMessage(toAppError(error).code));
    }
  }, []);

  const refreshTikTok = useCallback(async () => {
    setTiktokBusy(true);
    try {
      await loadTikTok();
    } finally {
      setTiktokBusy(false);
    }
  }, [loadTikTok]);

  useFocusEffect(
    useCallback(() => {
      if (!configured) return undefined;
      const task = requestAnimationFrame(() => {
        void loadTikTok();
      });
      return () => cancelAnimationFrame(task);
    }, [configured, loadTikTok]),
  );

  const connectTikTok = async () => {
    setTiktokBusy(true);
    setTiktokError(null);
    try {
      await Linking.openURL(await startTikTokAuthorization());
    } catch (error) {
      setTiktokError(userMessage(toAppError(error).code));
    } finally {
      setTiktokBusy(false);
    }
  };

  const createTikTokExport = async () => {
    setTiktokBusy(true);
    setTiktokError(null);
    try {
      const requestId = await requestTikTokExport();
      setExportStatus({ requestId, status: 'pending' });
      setTiktokVideos([]);
    } catch (error) {
      setTiktokError(userMessage(toAppError(error).code));
    } finally {
      setTiktokBusy(false);
    }
  };

  const downloadTikTokVideo = (video) => {
    start({
      pageUrl: 'https://www.tiktok.com/',
      info: {
        id: video.id,
        platform: 'tiktok',
        title: video.title,
        thumbnail: null,
        duration: null,
      },
      format: {
        id: video.id,
        mediaType: 'video',
        quality: 'Original',
        height: null,
        bitrate: null,
        sizeBytes: null,
        mime: 'video/mp4',
        ext: 'mp4',
        hasAudio: true,
        url: video.downloadUrl,
        mode: 'direct',
      },
      tiktokGrant: video.grant,
    });
  };

  return (
    <Screen scroll>
      <Header title="Cuenta" showBack />
      {configured ? (
        <Card className="mb-4 gap-4">
          <Text variant="heading">Exportar tus videos de TikTok</Text>
          <Text variant="caption" tone="muted">
            Solo se muestran publicaciones de la cuenta que autorices mediante la exportación
            oficial de TikTok.
          </Text>
          {tiktokConnection?.connected ? (
            <Text>Cuenta de TikTok conectada.</Text>
          ) : (
            <Button
              label="Conectar mi cuenta de TikTok"
              loading={tiktokBusy}
              disabled={!tiktokConnection?.configured}
              onPress={() => void connectTikTok()}
            />
          )}
          {tiktokConnection && !tiktokConnection.configured ? (
            <Text variant="caption" tone="muted">
              El backend todavía no tiene configuradas las credenciales de TikTok.
            </Text>
          ) : null}
          {tiktokConnection?.connected ? (
            <>
              <Button
                label="Solicitar exportación oficial"
                loading={tiktokBusy}
                onPress={() => void createTikTokExport()}
              />
              <Button
                label="Actualizar estado"
                variant="outlined"
                loading={tiktokBusy}
                onPress={() => void refreshTikTok()}
              />
              {exportStatus?.status ? (
                <Text variant="caption" tone="muted">
                  Estado de la exportación: {exportStatus.status}
                </Text>
              ) : null}
              {tiktokVideos.map((video) => (
                <View
                  key={video.id}
                  className="gap-2 rounded-xl border border-outline p-3 dark:border-outline-dark"
                >
                  <Text numberOfLines={2}>{video.title}</Text>
                  <Button
                    label="Descargar video propio"
                    variant="secondary"
                    onPress={() => downloadTikTokVideo(video)}
                  />
                </View>
              ))}
            </>
          ) : null}
          {tiktokError ? <Text tone="error">{tiktokError}</Text> : null}
        </Card>
      ) : null}
      <Card className="gap-4">
        <Text variant="heading">Acceso de administrador</Text>
        {account.role === 'ADMIN' ? (
          <>
            <Text>Sesión de administrador activa.</Text>
            {account.error ? <Text tone="error">{account.error}</Text> : null}
            <Button
              label="Cerrar sesión"
              variant="outlined"
              loading={busy}
              onPress={() => void account.logout()}
            />
          </>
        ) : (
          <>
            <Text variant="caption" tone="muted">
              Inicia sesión con las credenciales de administrador.
            </Text>
            <View className="gap-3">
              <TextInput
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                autoComplete="email"
                keyboardType="email-address"
                placeholder="Correo"
                placeholderTextColor={colors.contentMuted}
                accessibilityLabel="Correo de administrador"
                className="min-h-[48px] rounded-xl border border-outline px-4 font-body text-base text-content dark:border-outline-dark dark:text-content-dark"
              />
              <TextInput
                value={password}
                onChangeText={setPassword}
                autoCapitalize="none"
                autoComplete="current-password"
                secureTextEntry
                placeholder="Contraseña"
                placeholderTextColor={colors.contentMuted}
                accessibilityLabel="Contraseña de administrador"
                className="min-h-[48px] rounded-xl border border-outline px-4 font-body text-base text-content dark:border-outline-dark dark:text-content-dark"
              />
            </View>
            {account.error ? <Text tone="error">{account.error}</Text> : null}
            {!configured ? (
              <Text variant="caption" tone="muted">
                El inicio de sesión requiere conectar la app al backend real.
              </Text>
            ) : null}
            <Button
              label="Iniciar sesión"
              icon="login"
              loading={busy}
              disabled={!configured || !email.trim() || !password}
              onPress={login}
            />
          </>
        )}
      </Card>
      <PermissionGate {...gateProps} />
    </Screen>
  );
}
