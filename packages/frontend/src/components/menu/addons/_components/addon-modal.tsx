import React, { useState, useEffect, useRef } from 'react';
import type { Option } from '@aiolivetv/core';
import { Button } from '../../../ui/button';
import { Modal } from '../../../ui/modal';
import TemplateOption from '../../../shared/template-option';
import MarkdownLite from '../../../shared/markdown-lite';
import { useMode } from '@/context/mode';
import { toast } from 'sonner';
import { api, fetchChannels, type ChannelsResponse } from '@/lib/api';
import { useUserData } from '@/context/userData';
import { sourceActions } from '../../channels/utils';
import { Switch } from '../../../ui/switch';

export function AddonModal({
  open,
  onOpenChange,
  mode,
  presetMetadata,
  initialValues = {},
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  mode: 'add' | 'edit';
  presetMetadata?: any;
  initialValues?: Record<string, any>;
  onSubmit: (values: Record<string, any>) => void;
}) {
  const { mode: configMode, easySetup, setupLanguage } = useMode();
  const { userData } = useUserData();
  const [sourceTest, setSourceTest] = useState<{
    options: string;
    data: ChannelsResponse;
  } | null>(null);
  const testRequest = useRef<AbortController | null>(null);
  const [values, setValues] = useState<Record<string, any>>(initialValues);
  const [testingConnection, setTestingConnection] = useState(false);
  const [epgDiscovery, setEpgDiscovery] = useState<{
    sourceUrl: string;
    urls: string[];
  } | null>(null);
  const epgRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    setTestingConnection(false);
    if (open) {
      setValues(initialValues);
      setEpgDiscovery(null);
      setSourceTest(null);
    } else {
      // when closing, delay the reset to allow the animation to finish
      // so that the user doesn't see the values being reset
      setTimeout(() => {
        setValues(initialValues);
      }, 150);
    }
    return () => {
      epgRequest.current?.abort();
      epgRequest.current = null;
      testRequest.current?.abort();
      testRequest.current = null;
    };
  }, [open, initialValues]);
  useEffect(() => {
    testRequest.current?.abort();
    testRequest.current = null;
    setTestingConnection(false);
  }, [values.options]);

  async function handleSourceTest() {
    const controller = new AbortController();
    testRequest.current?.abort();
    testRequest.current = controller;
    setTestingConnection(true);
    setSourceTest(null);
    const instanceId = crypto.randomUUID();
    const options = JSON.stringify(values.options);
    try {
      const data = await fetchChannels(
        {
          ...userData,
          presets: [
            ...userData.presets,
            {
              type: presetMetadata.ID,
              instanceId,
              enabled: true,
              options: values.options,
            },
          ],
        },
        {
          refresh: true,
          testOnly: true,
          refreshPresets: [instanceId],
          signal: controller.signal,
        }
      );
      if (!controller.signal.aborted) setSourceTest({ options, data });
    } catch {
      if (!controller.signal.aborted)
        toast.error(
          setupLanguage === 'pt-BR'
            ? 'Não foi possível testar a fonte. Verifique os campos e tente novamente.'
            : 'Could not test the source. Check the fields and try again.'
        );
    } finally {
      if (testRequest.current === controller) {
        setTestingConnection(false);
        testRequest.current = null;
      }
    }
  }
  let dynamicOptions: Option[] = presetMetadata?.OPTIONS || [];
  if (configMode === 'noob') {
    dynamicOptions = dynamicOptions.filter((opt: any) => {
      if (opt?.showInSimpleMode === false) return false;
      if (opt?.advanced === true) return false;
      return true;
    });
  }

  // Check if all required fields are filled
  const allRequiredFilled = dynamicOptions.every((opt: any) => {
    if (!opt.required) return true;
    if (opt.type === 'action' || opt.type === 'alert') return true;
    const val = values.options?.[opt.id];
    // For booleans, false is valid; for others, check for empty string/null/undefined
    if (opt.type === 'boolean') return typeof val === 'boolean';
    return val !== undefined && val !== null && val !== '';
  });

  async function handleTestConnection() {
    const presetId = presetMetadata?.ID;
    if (presetId !== 'tvheadend' && presetId !== 'pluto-tv') return;
    const options = values.options || {};
    if (presetId === 'tvheadend' && !options.url) {
      toast.error('Informe a Server URL antes de testar');
      return;
    }
    setTestingConnection(true);
    try {
      const result =
        presetId === 'pluto-tv'
          ? await api<{
              code: string;
              message: string;
              channelCount?: number;
              channelsWithEpg?: number;
              epgMatchPercent?: number;
              region?: string;
            }>('POST /plutotv/test', {
              body: {
                region: options.region || 'br',
                timeout: options.timeout,
              },
            })
          : await api<{
              code: string;
              message: string;
              channelCount?: number;
            }>('POST /tvheadend/test', {
              body: {
                url: options.url,
                username: options.username || '',
                password: options.password || '',
                timeout: options.timeout,
              },
            });
      if (result.code === 'ok') {
        toast.success(result.message);
      } else if (result.code === 'no_channels' || result.code === 'partial') {
        toast.warning(result.message);
      } else {
        toast.error(result.message);
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to test connection'
      );
    } finally {
      setTestingConnection(false);
    }
  }

  async function handleDiscoverEpg() {
    const sourceUrl = values.options?.sourceUrl;
    if (!sourceUrl) return;
    setTestingConnection(true);
    setEpgDiscovery(null);
    const controller = new AbortController();
    epgRequest.current = controller;
    try {
      const result = await api<{ urls: string[] }>('POST /catalogs/m3u/epg', {
        body: { sourceUrl, timeout: values.options?.timeout },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setEpgDiscovery({ sourceUrl, urls: result.urls });
      setValues((current) => ({ ...current, epgUrls: [] }));
      if (!result.urls.length)
        toast.info('This playlist does not declare an EPG guide.');
    } catch (error) {
      if (controller.signal.aborted) return;
      toast.error(
        error instanceof Error ? error.message : 'Failed to find EPG guides'
      );
    } finally {
      if (epgRequest.current === controller) {
        setTestingConnection(false);
        epgRequest.current = null;
      }
    }
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();

    for (const opt of dynamicOptions) {
      if (opt.constraints) {
        const val = values.options?.[opt.id];
        if (typeof val === 'string') {
          if (opt.constraints.min && val.length < opt.constraints.min) {
            toast.error(
              `${opt.name} must be at least ${opt.constraints.min} characters`
            );
            return false;
          }
          if (opt.constraints.max && val.length > opt.constraints.max) {
            toast.error(
              `${opt.name} must be at most ${opt.constraints.max} characters`
            );
            return false;
          }
        } else if (typeof val === 'number') {
          if (opt.constraints.min && val < opt.constraints.min) {
            toast.error(`${opt.name} must be at least ${opt.constraints.min}`);
            return false;
          }
          if (opt.constraints.max && val > opt.constraints.max) {
            toast.error(`${opt.name} must be at most ${opt.constraints.max}`);
            return false;
          }
        } else if (opt.type === 'multi-select') {
          if (opt.constraints.max && val.length > opt.constraints.max) {
            toast.error(
              `${opt.name} must be at most ${opt.constraints.max} items`
            );
            return false;
          }
          if (opt.constraints.min && val.length < opt.constraints.min) {
            toast.error(
              `${opt.name} must be at least ${opt.constraints.min} items`
            );
            return false;
          }
        }
      }
    }
    if (allRequiredFilled) {
      onSubmit({
        ...values,
        epgUrls:
          epgDiscovery?.sourceUrl === values.options?.sourceUrl
            ? (values.epgUrls ?? [])
            : [],
      });
    } else {
      toast.error('Please fill in all required fields');
    }
  }

  return (
    <Modal
      open={open}
      description={<MarkdownLite>{presetMetadata?.DESCRIPTION}</MarkdownLite>}
      onOpenChange={onOpenChange}
      title={
        mode === 'add'
          ? `Install ${presetMetadata?.NAME}`
          : `Edit ${presetMetadata?.NAME}`
      }
    >
      <form className="space-y-4" onSubmit={handleFormSubmit}>
        {dynamicOptions.map((opt: any) => (
          <div key={opt.id} className="mb-2">
            {opt.type === 'action' && opt.id === 'discoverEpg' ? (
              <div className="space-y-3">
                <Button
                  type="button"
                  intent="primary-subtle"
                  disabled={testingConnection || !values.options?.sourceUrl}
                  onClick={handleDiscoverEpg}
                >
                  {testingConnection ? 'Finding guides…' : opt.name}
                </Button>
                {epgDiscovery?.sourceUrl === values.options?.sourceUrl
                  ? epgDiscovery?.urls.map((url) => (
                      <Switch
                        key={url}
                        label={`Add XMLTV: ${new URL(url).hostname}${new URL(url).pathname}`}
                        value={(values.epgUrls ?? []).includes(url)}
                        onValueChange={(selected) =>
                          setValues((current) => ({
                            ...current,
                            epgUrls: selected
                              ? [...(current.epgUrls ?? []), url]
                              : (current.epgUrls ?? []).filter(
                                  (item: string) => item !== url
                                ),
                          }))
                        }
                      />
                    ))
                  : null}
                <p className="text-xs text-[--muted]">{opt.description}</p>
              </div>
            ) : opt.type === 'action' && opt.id === 'testConnection' ? (
              <div>
                <Button
                  type="button"
                  className="w-full"
                  intent={(opt.buttonIntent as any) ?? 'primary-subtle'}
                  disabled={testingConnection}
                  onClick={handleTestConnection}
                >
                  {testingConnection ? 'Testando…' : opt.name}
                </Button>
                {opt.description && (
                  <div className="text-xs text-[--muted] mt-1">
                    <MarkdownLite>{opt.description}</MarkdownLite>
                  </div>
                )}
              </div>
            ) : (
              <TemplateOption
                option={opt}
                value={values.options?.[opt.id]}
                onChange={(v: any) =>
                  setValues((val) => ({
                    ...val,
                    options: { ...val.options, [opt.id]: v },
                  }))
                }
                disabled={false}
              />
            )}
          </div>
        ))}
        {easySetup && (
          <div className="space-y-2">
            <Button
              type="button"
              intent="primary-subtle"
              disabled={!allRequiredFilled || testingConnection}
              onClick={handleSourceTest}
            >
              {setupLanguage === 'pt-BR'
                ? 'Testar fonte antes de adicionar'
                : 'Test source before adding'}
            </Button>
            {testingConnection && testRequest.current && (
              <Button
                type="button"
                intent="gray-outline"
                onClick={() => {
                  testRequest.current?.abort();
                  setTestingConnection(false);
                }}
              >
                {setupLanguage === 'pt-BR' ? 'Cancelar teste' : 'Cancel test'}
              </Button>
            )}
            {sourceTest?.options === JSON.stringify(values.options) &&
              sourceTest.data.sources.map((source) => (
                <p key={source.instanceId} className="text-sm" role="status">
                  {source.ok
                    ? `${source.channelCount} channels · ${source.streamCount} streams · ${source.programCount ?? 0} programmes`
                    : sourceActions[source.issue ?? 'unavailable']}
                </p>
              ))}
          </div>
        )}
        <Button
          className="w-full mt-2"
          type="submit"
          disabled={!allRequiredFilled || testingConnection}
        >
          {mode === 'add' ? 'Install' : 'Update'}
        </Button>
      </form>
    </Modal>
  );
}
