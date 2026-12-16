import { useMenu } from '@/context/menu';
import { lazy, Suspense } from 'react';
import { LoadingSpinner } from './ui/loading-spinner';
import { AboutMenu } from './menu/about';
import { useMode } from '@/context/mode';
import { useUserData } from '@/context/userData';
import { SettingsCard } from './shared/settings-card';
import { Button } from './ui/button';
import { TextInput } from './ui/text-input';
const AddonsMenu = lazy(() =>
  import('./menu/addons').then((module) => ({ default: module.AddonsMenu }))
);
const ServicesMenu = lazy(() =>
  import('./menu/services').then((module) => ({ default: module.ServicesMenu }))
);
const MiscellaneousMenu = lazy(() =>
  import('./menu/miscellaneous').then((module) => ({
    default: module.MiscellaneousMenu,
  }))
);
const SaveInstallMenu = lazy(() =>
  import('./menu/save-install').then((module) => ({
    default: module.SaveInstallMenu,
  }))
);
const FormatterMenu = lazy(() =>
  import('./menu/formatter').then((module) => ({
    default: module.FormatterMenu,
  }))
);
const SortingMenu = lazy(() =>
  import('./menu/sorting').then((module) => ({ default: module.SortingMenu }))
);
const ChannelsMenu = lazy(() =>
  import('./menu/channels').then((module) => ({ default: module.ChannelsMenu }))
);

export function MenuContent() {
  return (
    <Suspense fallback={<LoadingSpinner />}>
      <EasySetup />
      <SelectedMenu />
    </Suspense>
  );
}

function EasySetup() {
  const { selectedMenu, setSelectedMenu } = useMenu();
  const { userData } = useUserData();
  const {
    easySetup,
    setEasySetup,
    setMode,
    setupLanguage,
    setSetupLanguage,
    setupCountry,
    setSetupCountry,
  } = useMode();
  const pt = setupLanguage === 'pt-BR';
  if (!easySetup && selectedMenu !== 'about') return null;
  const steps = [
    {
      menu: 'addons' as const,
      label: pt ? '1. Adicionar fontes' : '1. Add sources',
    },
    {
      menu: 'channels' as const,
      label: pt ? '2. Testar e revisar canais' : '2. Test and review channels',
    },
    {
      menu: 'save-install' as const,
      label: pt ? '3. Salvar e instalar' : '3. Save and install',
    },
  ];
  return (
    <div className="px-4 pt-4 sm:px-8">
      <SettingsCard
        title="Easy Setup"
        description={
          pt
            ? 'Adicione uma fonte, revise os canais e salve. EPG é opcional; o guia nativo depende do cliente Stremio.'
            : 'Add a source, review channels and save. EPG is optional; native guide support depends on your Stremio client.'
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              intent={pt ? 'gray-outline' : 'primary'}
              onClick={() => setSetupLanguage('en')}
            >
              English
            </Button>
            <Button
              size="sm"
              intent={pt ? 'primary' : 'gray-outline'}
              onClick={() => setSetupLanguage('pt-BR')}
            >
              Português (Brasil)
            </Button>
          </div>
          {!easySetup ? (
            <Button
              intent="primary"
              onClick={() => {
                setMode('noob');
                setEasySetup(true);
                setSelectedMenu('addons');
              }}
            >
              {pt ? 'Iniciar configuração guiada' : 'Start guided setup'}
            </Button>
          ) : (
            <>
              {selectedMenu === 'addons' && (
                <TextInput
                  label={
                    pt
                      ? 'País sugerido (código de duas letras, opcional)'
                      : 'Suggested country (two-letter code, optional)'
                  }
                  placeholder="br / us / gb"
                  value={setupCountry}
                  maxLength={2}
                  onChange={(event) =>
                    setSetupCountry(
                      event.target.value.toLowerCase().replace(/[^a-z]/g, '')
                    )
                  }
                />
              )}
              <div className="flex flex-wrap gap-2">
                {steps.map((step, index) => (
                  <Button
                    key={step.menu}
                    size="sm"
                    intent={
                      selectedMenu === step.menu ? 'primary' : 'gray-outline'
                    }
                    disabled={
                      index > 0 &&
                      !userData.presets.some((preset) => preset.enabled)
                    }
                    onClick={() => setSelectedMenu(step.menu)}
                  >
                    {step.label}
                  </Button>
                ))}
                <Button
                  size="sm"
                  intent="gray-outline"
                  onClick={() => setEasySetup(false)}
                >
                  {pt ? 'Sair do assistente' : 'Exit guided setup'}
                </Button>
              </div>
              <p className="text-sm text-[--muted]">
                {pt
                  ? 'Alterações ficam no rascunho até Salvar. Em Channels, selecione os grupos desejados e revise conflitos. Depois de salvar, instale no Stremio ou copie o manifest.'
                  : 'Changes stay in your draft until Save. In Channels, select your groups and review conflicts. After saving, install in Stremio or copy the manifest.'}
              </p>
            </>
          )}
        </div>
      </SettingsCard>
    </div>
  );
}

function SelectedMenu() {
  const { selectedMenu } = useMenu();

  switch (selectedMenu) {
    case 'about':
      return <AboutMenu />;
    case 'addons':
      return <AddonsMenu />;
    case 'services':
      return <ServicesMenu />;
    case 'channels':
      return <ChannelsMenu />;
    case 'sorting':
      return <SortingMenu />;
    case 'formatter':
      return <FormatterMenu />;
    case 'miscellaneous':
      return <MiscellaneousMenu />;
    case 'save-install':
      return <SaveInstallMenu />;
    default:
      return (
        <div className="p-8">
          <h2 className="text-2xl font-bold mb-4">{selectedMenu}</h2>
          <p className="text-gray-400">This section is under construction.</p>
        </div>
      );
  }
}
